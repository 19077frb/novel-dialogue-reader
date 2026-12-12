"""人工更正与撤销。

一次请求 = 一个事务 = 一个一致结果：

1. 校验版本（并发旧页面 → 409，不改任何数据）。
2. 写 `corrections`（前值/后值/期望版本/实际版本）。
3. 写 `annotation_history` 旧快照（撤销靠它，历史永不硬删除）。
4. 改当前投影（`USER_CONFIRMED` / `UNKNOWN`）并 `user_locked=true`。
5. 解决选中目标上的待确认项；单句更正不否定其他对白。
6. 不做任何模型调用（本模块不导入任何适配器）。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..api.errors import ApiError
from ..domain.corrections import (
    CorrectionOut,
    GapCorrectionIn,
    GapCorrectionOut,
    QuoteCorrectionIn,
    ReviewItemCountsOut,
    UndoOut,
)
from ..domain.enums import (
    EXPRESSION_OWNER_KINDS,
    AnnotationSource,
    AnnotationStatus,
    Assignment,
    CorrectionAction,
    CorrectionTargetType,
    ErrorCode,
    GapDecision,
    QuoteKind,
    ReviewReason,
    SceneStatus,
    SpeakerBasis,
)
from ..json_values import load_json
from ..storage.models import (
    Annotation,
    AnnotationHistory,
    Correction,
    Gap,
    Quote,
    Scene,
    SpeakerGroup,
)
from ..storage.transactions import VersionConflict, check_version
from .history import annotation_snapshot, apply_snapshot, write_annotation_history
from .invalidator import (
    mark_stale,
    resolve_review_items,
    upsert_review_item,
)
from .review import review_count_map
from .scenes import (
    ensure_membership,
    ensure_scene_for_quote,
    label_map_for_scene,
    move_annotations_to_scene,
    next_display_label,
    quote_order,
)

CORRECTION_VERSION = "correction-1"
ALLOWED_QUOTE_ACTIONS = {
    CorrectionAction.ASSIGN_EXISTING,
    CorrectionAction.CREATE_SPEAKER,
    CorrectionAction.SET_KIND,
    CorrectionAction.MARK_UNKNOWN,
}


@dataclass
class QuoteCorrectionOutcome:
    correction_ids: list[str] = field(default_factory=list)
    action: CorrectionAction = CorrectionAction.ASSIGN_EXISTING
    affected_quote_ids: list[str] = field(default_factory=list)
    stale_quote_ids: list[str] = field(default_factory=list)
    stale_window_ids: list[str] = field(default_factory=list)
    created_group_ids: list[str] = field(default_factory=list)
    resolved_review_item_ids: list[str] = field(default_factory=list)
    annotation_versions: dict[str, int] = field(default_factory=dict)
    scene_id: str | None = None
    scene_version: int | None = None


def _resolve_existing_group(session: Session, *, scene_id: str, ref: str) -> SpeakerGroup:
    group = session.get(SpeakerGroup, ref)
    if group is not None and group.scene_id == scene_id:
        return group
    by_label = session.execute(
        select(SpeakerGroup).where(
            SpeakerGroup.scene_id == scene_id, SpeakerGroup.display_label == ref
        )
    ).scalar_one_or_none()
    if by_label is not None:
        return by_label
    if group is not None and group.scene_id != scene_id:
        raise ApiError.validation(
            "该说话人分组属于其它场景，不能跨场景关联",
            reason="CROSS_SCENE_SPEAKER",
            speaker_ref=ref,
            speaker_scene_id=group.scene_id,
            scene_id=scene_id,
        )
    raise ApiError.validation(
        "场景内没有这个说话人分组",
        reason="SPEAKER_NOT_IN_SCENE",
        speaker_ref=ref,
        scene_id=scene_id,
        available_labels=sorted(label_map_for_scene(session, scene_id).values()),
    )


def _get_or_create_annotation(session: Session, *, quote: Quote, scene: Scene) -> Annotation:
    """普通对白也要能人工更正：还没有模型结果时先建一个「未处理」占位标注。"""

    annotation = session.execute(
        select(Annotation).where(Annotation.quote_id == quote.id)
    ).scalar_one_or_none()
    if annotation is not None:
        return annotation
    annotation = Annotation(
        quote_id=quote.id,
        scene_id=scene.id,
        kind=QuoteKind.SPEECH,
        assignment=Assignment.UNKNOWN,
        basis=SpeakerBasis.INSUFFICIENT,
        speaker_id=None,
        status=AnnotationStatus.UNKNOWN,
        source=AnnotationSource.USER,
        evidence_refs_json="[]",
        visible_from_cp=quote.start_cp,
        dependency_hash=None,
        stale=False,
        user_locked=False,
    )
    session.add(annotation)
    session.flush()
    ensure_membership(session, quote_id=quote.id, scene_id=scene.id, revision=scene.version)
    return annotation


def _apply_quote_action(
    session: Session,
    *,
    annotation: Annotation,
    quote: Quote,
    payload: QuoteCorrectionIn,
    scene: Scene,
    created_group_ids: list[str],
    reuse_group_id: str | None,
) -> str | None:
    """按动作改写当前投影；返回 create_speaker 建立（或复用）的分组 ID。"""

    action = CorrectionAction(payload.action)
    if action is CorrectionAction.ASSIGN_EXISTING:
        group = _resolve_existing_group(session, scene_id=scene.id, ref=payload.speaker_ref)
        annotation.kind = payload.kind or QuoteKind.SPEECH
        annotation.assignment = Assignment.EXISTING
        annotation.basis = SpeakerBasis.DIRECT
        annotation.speaker_id = group.id
        annotation.status = AnnotationStatus.USER_CONFIRMED
        return None
    if action is CorrectionAction.CREATE_SPEAKER:
        group_id = reuse_group_id
        if group_id is None:
            group = SpeakerGroup(
                scene_id=scene.id,
                first_quote_id=quote.id,
                display_label=next_display_label(session, scene.id),
                evidence_refs_json="[]",
            )
            session.add(group)
            session.flush()
            group_id = group.id
            created_group_ids.append(group_id)
        annotation.kind = payload.kind or QuoteKind.SPEECH
        annotation.assignment = Assignment.NEW
        annotation.basis = SpeakerBasis.DIRECT
        annotation.speaker_id = group_id
        annotation.status = AnnotationStatus.USER_CONFIRMED
        return group_id
    if action is CorrectionAction.SET_KIND:
        annotation.kind = payload.kind
        if payload.kind not in EXPRESSION_OWNER_KINDS:
            annotation.assignment = None
            annotation.basis = None
            annotation.speaker_id = None
            annotation.status = AnnotationStatus.USER_CONFIRMED
            return None
        if payload.speaker_ref:
            group = _resolve_existing_group(session, scene_id=scene.id, ref=payload.speaker_ref)
            annotation.assignment = Assignment.EXISTING
            annotation.basis = SpeakerBasis.DIRECT
            annotation.speaker_id = group.id
            annotation.status = AnnotationStatus.USER_CONFIRMED
        elif annotation.speaker_id:
            annotation.assignment = Assignment.EXISTING
            annotation.basis = annotation.basis or SpeakerBasis.DIRECT
            annotation.status = AnnotationStatus.USER_CONFIRMED
        else:
            annotation.assignment = Assignment.UNKNOWN
            annotation.basis = SpeakerBasis.INSUFFICIENT
            annotation.status = AnnotationStatus.UNKNOWN
        return None
    # MARK_UNKNOWN：锁定「未知」本身，不新建人物、不改类型
    annotation.speaker_id = None
    annotation.status = AnnotationStatus.UNKNOWN
    if annotation.kind in EXPRESSION_OWNER_KINDS:
        annotation.assignment = Assignment.UNKNOWN
        annotation.basis = SpeakerBasis.INSUFFICIENT
    else:
        annotation.assignment = None
        annotation.basis = None
    return None

def apply_quote_correction(
    session: Session, *, target: Quote, payload: QuoteCorrectionIn
) -> QuoteCorrectionOutcome:
    action = CorrectionAction(payload.action)
    if action not in ALLOWED_QUOTE_ACTIONS:
        raise ApiError.validation("该动作不属于对白更正", action=action.value)

    scene = ensure_scene_for_quote(
        session, book_version_id=target.book_version_id, quote=target
    )
    ordered = quote_order(session, [target.id, *(payload.quote_ids or [])])
    # 显式多目标必须落在同一个场景，避免把别的场景的对白误关联过来
    for quote_id in ordered:
        quote = session.get(Quote, quote_id)
        if quote is None or quote.book_version_id != target.book_version_id:
            raise ApiError.validation("对白不存在或不属于当前书籍版本", quote_id=quote_id)
        if quote.id == target.id:
            continue
        other_scene = ensure_scene_for_quote(
            session, book_version_id=quote.book_version_id, quote=quote
        )
        if other_scene.id != scene.id:
            raise ApiError.validation(
                "一次更正只能覆盖同一个场景内的对白",
                reason="CROSS_SCENE_SCOPE",
                quote_id=quote_id,
                scene_id=scene.id,
                other_scene_id=other_scene.id,
            )
    if payload.expected_scene_version is not None:
        check_version(scene, payload.expected_scene_version)

    outcome = QuoteCorrectionOutcome(action=action, scene_id=scene.id)
    reuse_group_id: str | None = None
    for index, quote_id in enumerate(ordered):
        quote = session.get(Quote, quote_id)
        assert quote is not None
        annotation = _get_or_create_annotation(session, quote=quote, scene=scene)
        if index == 0:
            check_version(annotation, payload.expected_version)
        before = annotation_snapshot(annotation)
        correction = Correction(
            target_type=CorrectionTargetType.QUOTE,
            target_id=quote.id,
            action=action,
            before_json=json.dumps(before, ensure_ascii=False),
            after_json="{}",
            expected_version=payload.expected_version if index == 0 else annotation.version,
            applied_version=None,
        )
        session.add(correction)
        session.flush()
        write_annotation_history(session, [annotation], correction_id=correction.id)
        reuse_group_id = _apply_quote_action(
            session,
            annotation=annotation,
            quote=quote,
            payload=payload,
            scene=scene,
            created_group_ids=outcome.created_group_ids,
            reuse_group_id=reuse_group_id,
        )
        annotation.source = AnnotationSource.USER
        annotation.user_locked = True
        annotation.stale = False
        annotation.version = int(annotation.version) + 1
        session.flush()
        correction.after_json = json.dumps(annotation_snapshot(annotation), ensure_ascii=False)
        correction.applied_version = annotation.version

        outcome.correction_ids.append(correction.id)
        outcome.affected_quote_ids.append(quote.id)
        outcome.annotation_versions[quote.id] = annotation.version
        outcome.resolved_review_item_ids.extend(
            resolve_review_items(session, quote_id=quote.id, correction_id=correction.id)
        )

    if outcome.created_group_ids:
        # 参与者结构变了：场景版本递增，供场景级并发校验使用
        scene.version = int(scene.version) + 1
        session.flush()
    outcome.scene_version = scene.version
    return outcome


def correction_out(outcome: QuoteCorrectionOutcome, counts: ReviewItemCountsOut) -> CorrectionOut:
    return CorrectionOut(
        correction_id=outcome.correction_ids[0] if outcome.correction_ids else "",
        correction_ids=list(outcome.correction_ids),
        action=outcome.action,
        target_type=CorrectionTargetType.QUOTE,
        target_id=outcome.affected_quote_ids[0] if outcome.affected_quote_ids else "",
        affected_quote_ids=list(outcome.affected_quote_ids),
        stale_quote_ids=list(outcome.stale_quote_ids),
        stale_window_ids=list(outcome.stale_window_ids),
        created_group_ids=list(outcome.created_group_ids),
        resolved_review_item_ids=list(dict.fromkeys(outcome.resolved_review_item_ids)),
        annotation_versions=dict(outcome.annotation_versions),
        scene_id=outcome.scene_id,
        scene_version=outcome.scene_version,
        updated_review_counts=review_count_map(counts),
    )


@dataclass
class GapCorrectionOutcome:
    correction_id: str = ""
    gap_id: str = ""
    decision: GapDecision = GapDecision.CONTINUE
    previous_decision: GapDecision = GapDecision.CONTINUE
    affected_quote_ids: list[str] = field(default_factory=list)
    stale_quote_ids: list[str] = field(default_factory=list)
    stale_window_ids: list[str] = field(default_factory=list)
    closed_scene_ids: list[str] = field(default_factory=list)
    opened_scene_id: str | None = None
    resolved_review_item_ids: list[str] = field(default_factory=list)
    created_review_item_ids: list[str] = field(default_factory=list)


def _gap_scenes(session: Session, gap: Gap) -> tuple[Scene | None, Scene | None]:
    """边界只关联左右两条外层引语。未标注的一侧不能用远处场景代替。"""
    pair = dict(session.execute(
        select(Annotation.quote_id, Scene)
        .join(Scene, Scene.id == Annotation.scene_id)
        .where(
            Annotation.quote_id.in_([gap.left_quote_id, gap.right_quote_id]),
            Scene.book_version_id == gap.book_version_id,
        )
    ).all())
    return pair.get(gap.left_quote_id), pair.get(gap.right_quote_id)


def apply_gap_correction(
    session: Session, *, gap: Gap, payload: GapCorrectionIn
) -> GapCorrectionOutcome:
    outcome = GapCorrectionOutcome(
        gap_id=gap.id, decision=payload.decision, previous_decision=gap.proposed_decision,
    )
    if (payload.expected_decision is not None
            and payload.expected_decision is not gap.proposed_decision):
        raise _gap_conflict(gap)
    left, right = _gap_scenes(session, gap)
    if left is not None:
        check_version(left, payload.expected_scene_version)
    elif payload.expected_scene_version is not None:
        raise _gap_conflict(gap)

    before = {
        "proposed_decision": gap.proposed_decision.value,
        "scene_id": left.id if left else None,
        "scene_version": left.version if left else None,
    }
    after: dict[str, Any] = {"proposed_decision": payload.decision.value}
    correction = Correction(
        target_type=CorrectionTargetType.GAP,
        target_id=gap.id,
        action=CorrectionAction.SET_GAP_DECISION,
        expected_version=payload.expected_scene_version,
    )
    session.add(correction)
    session.flush()
    outcome.correction_id = correction.id
    split = payload.decision is GapDecision.BREAK and left is right
    merge = payload.decision in {GapDecision.CONTINUE, GapDecision.UPDATE} and left is not right
    if left and right and (split or merge):
        # 按原文顺序只读取要移动的这一段。独立处理的范围可能留下重叠场景。
        stmt = (
            select(Annotation)
            .join(Quote, Quote.id == Annotation.quote_id)
            .where(Annotation.scene_id == right.id, Quote.book_version_id == gap.book_version_id)
            .order_by(Quote.start_cp, Quote.id)
        )
        if merge and session.scalar(
            stmt.with_only_columns(Quote.id).select_from(Annotation)
            .where(Quote.start_cp < gap.end_cp).limit(1)
        ):
            raise ApiError.validation("两侧场景范围交叠，请先核对相邻对白。")
        moving = list(session.scalars(stmt.where(Quote.start_cp >= gap.end_cp)))
        if not moving:
            raise _gap_conflict(gap)
        write_annotation_history(session, moving, correction_id=correction.id)
        before.update(left_status=left.status.value, left_end=left.end_cp)
        if split:
            target = Scene(
                book_version_id=gap.book_version_id, start_cp=gap.end_cp,
                end_cp=left.end_cp, status=left.status,
            )
            session.add(target)
            left.status = SceneStatus.CLOSED
            left.end_cp = gap.start_cp
            outcome.closed_scene_ids.append(left.id)
            session.flush()
            outcome.opened_scene_id = target.id
            after.update(opened_scene_id=target.id, other_version=target.version)
        else:
            target = left
            before.update(right_status=right.status.value, right_end=right.end_cp)
            left.status, left.end_cp = right.status, right.end_cp
            right.status = SceneStatus.CLOSED
            right.end_cp = right.start_cp
            right.version += 1
            outcome.closed_scene_ids.append(right.id)
            after.update(merged_scene_id=right.id, other_version=right.version)
        left.version += 1
        session.flush()
        created = move_annotations_to_scene(session, scene=target, rows=moving)
        outcome.affected_quote_ids = [row.quote_id for row in moving]
        after.update(moved_quote_ids=outcome.affected_quote_ids, created_group_ids=created)
        impact = mark_stale(session, moving, correction_id=correction.id)
        outcome.stale_quote_ids = impact.quote_ids
        outcome.stale_window_ids = impact.window_ids

    gap.proposed_decision = payload.decision
    correction.before_json = json.dumps(before, separators=(",", ":"))
    correction.after_json = json.dumps(after, separators=(",", ":"))
    correction.applied_version = left.version if left else None

    if payload.decision is GapDecision.UNCERTAIN:
        item = upsert_review_item(
            session,
            gap_id=gap.id,
            reason=ReviewReason.SCENE_BOUNDARY,
            candidates={"decision": payload.decision.value},
        )
        outcome.created_review_item_ids.append(item.id)
    else:
        outcome.resolved_review_item_ids.extend(
            resolve_review_items(session, gap_id=gap.id, correction_id=correction.id)
        )
    return outcome


def gap_correction_out(
    outcome: GapCorrectionOutcome, counts: ReviewItemCountsOut
) -> GapCorrectionOut:
    return GapCorrectionOut(
        correction_id=outcome.correction_id,
        gap_id=outcome.gap_id,
        decision=outcome.decision,
        previous_decision=outcome.previous_decision,
        affected_quote_ids=list(outcome.affected_quote_ids),
        stale_quote_ids=list(outcome.stale_quote_ids),
        closed_scene_ids=list(outcome.closed_scene_ids),
        opened_scene_id=outcome.opened_scene_id,
        resolved_review_item_ids=list(dict.fromkeys(outcome.resolved_review_item_ids)),
        created_review_item_ids=list(dict.fromkeys(outcome.created_review_item_ids)),
        updated_review_counts=review_count_map(counts),
    )

@dataclass
class UndoOutcome:
    correction_id: str = ""
    undo_correction_id: str = ""
    target_type: CorrectionTargetType = CorrectionTargetType.QUOTE
    target_id: str = ""
    restored: dict[str, Any] = field(default_factory=dict)
    affected_quote_ids: list[str] = field(default_factory=list)
    stale_quote_ids: list[str] = field(default_factory=list)
    stale_window_ids: list[str] = field(default_factory=list)


def get_correction_or_404(session: Session, correction_id: str) -> Correction:
    row = session.get(Correction, correction_id)
    if row is None:
        raise ApiError.not_found("更正记录不存在", correction_id=correction_id)
    return row


def _gap_conflict(gap: Gap) -> ApiError:
    return ApiError(
        ErrorCode.VERSION_CONFLICT,
        "场景边界或相关对白已有变化，无法安全应用这次操作。请重新读取后核对。",
        details={"gap_id": gap.id},
        status_code=409,
    )


def _undo_gap(
    session: Session, correction: Correction, before: dict, after: dict, outcome: UndoOutcome,
) -> UndoOutcome:
    gap = session.get(Gap, correction.target_id)
    if gap is None:
        raise ApiError.not_found("场景边界不存在，无法撤销", gap_id=correction.target_id)
    latest = session.scalar(
        select(Correction.id).where(
            Correction.target_id == gap.id, Correction.target_type == CorrectionTargetType.GAP,
        ).order_by(Correction.created_at.desc(), Correction.id.desc()).limit(1)
    )
    if (latest != correction.id or correction.action is CorrectionAction.UNDO
            or gap.proposed_decision.value != after.get("proposed_decision")):
        raise _gap_conflict(gap)
    left = session.get(Scene, before["scene_id"]) if before.get("scene_id") else None
    if left:
        check_version(left, correction.applied_version)
    moved = after.get("moved_quote_ids") or []
    undo = Correction(
        target_type=CorrectionTargetType.GAP, target_id=gap.id,
        action=CorrectionAction.UNDO, expected_version=correction.applied_version,
        before_json=correction.after_json,
    )
    session.add(undo)
    session.flush()
    if moved:
        merged = after.get("merged_scene_id")
        other = session.get(Scene, merged or after.get("opened_scene_id"))
        if (not left or not other or other.book_version_id != gap.book_version_id
                or left.book_version_id != gap.book_version_id):
            raise _gap_conflict(gap)
        # 旧合并缺失右场景原状态，不能假定它是开放场景。
        if merged and "right_status" not in before:
            raise _gap_conflict(gap)
        check_version(other, after.get("other_version", 1))
        source, target = (left, other) if merged else (other, left)
        # 每句原组已在历史中。只接受恰为上一版且由这次操作写下的快照。
        prior = session.execute(
            select(Annotation, AnnotationHistory.snapshot_json)
            .join(AnnotationHistory, AnnotationHistory.annotation_id == Annotation.id)
            .where(
                Annotation.quote_id.in_(moved), Annotation.scene_id == source.id,
                AnnotationHistory.correction_id == correction.id,
                AnnotationHistory.revision == Annotation.version - 1,
            )
        ).all()
        if len(prior) != len(moved):
            raise _gap_conflict(gap)
        if not merged and session.scalar(
            select(Annotation.id).where(
                Annotation.scene_id == other.id, Annotation.quote_id.not_in(moved),
            ).limit(1)
        ):
            raise _gap_conflict(gap)
        speakers = {}
        for row, raw in prior:
            snapshot = load_json(raw, {})
            if snapshot.get("scene_id") != target.id or "speaker_id" not in snapshot:
                raise _gap_conflict(gap)
            speakers[row.quote_id] = snapshot["speaker_id"]
        rows = [row for row, _ in prior]
        write_annotation_history(session, rows, correction_id=undo.id)
        left.status = SceneStatus(before.get("left_status", SceneStatus.OPEN))
        left.end_cp = before.get("left_end")
        left.version += 1
        other.status = SceneStatus(before["right_status"]) if merged else SceneStatus.CLOSED
        other.end_cp = before["right_end"] if merged else other.start_cp
        other.version += 1
        session.flush()
        move_annotations_to_scene(session, scene=target, rows=rows, speaker_map=speakers)
        outcome.affected_quote_ids = moved

    gap.proposed_decision = GapDecision(before["proposed_decision"])
    undo.after_json = correction.before_json
    undo.applied_version = left.version if left else None
    correction.undone_by = undo.id
    outcome.undo_correction_id = undo.id
    outcome.restored = {"proposed_decision": gap.proposed_decision.value}
    resolve_review_items(session, gap_id=gap.id, correction_id=undo.id)
    session.flush()
    return outcome


def undo_correction(session: Session, *, correction: Correction) -> UndoOutcome:
    """撤销一次人工更正；目标必须仍停在这次更正产生的版本上。

    - 版本不一致（其它页面又改过、或已有更新的修订）→ 409，且不改动任何数据。
    - 撤销不是硬删除：写一条 `action=undo` 的更正记录 + 一条标注历史，再恢复旧快照。
    """

    if correction.undone_by:
        raise ApiError(
            ErrorCode.VERSION_CONFLICT,
            "该更正已经被撤销过",
            details={
                "correction_id": correction.id,
                "undone_by": correction.undone_by,
                "reason": "ALREADY_UNDONE",
            },
            status_code=409,
        )

    outcome = UndoOutcome(
        correction_id=correction.id,
        target_type=correction.target_type,
        target_id=correction.target_id,
    )
    before = load_json(correction.before_json, {})
    after = load_json(correction.after_json, {})

    if correction.target_type in {CorrectionTargetType.QUOTE, CorrectionTargetType.ANNOTATION}:
        annotation = session.execute(
            select(Annotation).where(Annotation.quote_id == correction.target_id)
        ).scalar_one_or_none()
        if annotation is None:
            raise ApiError.not_found("标注已不存在，无法撤销", quote_id=correction.target_id)
        if (
            correction.applied_version is not None
            and annotation.version != correction.applied_version
        ):
            raise VersionConflict(
                entity="Annotation",
                target_id=annotation.id,
                expected=correction.applied_version,
                current=annotation.version,
            )
        undo_row = Correction(
            target_type=correction.target_type,
            target_id=correction.target_id,
            action=CorrectionAction.UNDO,
            before_json=json.dumps(annotation_snapshot(annotation), ensure_ascii=False),
            after_json="{}",
            expected_version=annotation.version,
            applied_version=None,
        )
        session.add(undo_row)
        session.flush()
        write_annotation_history(session, [annotation], correction_id=undo_row.id)
        apply_snapshot(annotation, before)
        annotation.version = int(annotation.version) + 1
        session.flush()
        undo_row.after_json = json.dumps(annotation_snapshot(annotation), ensure_ascii=False)
        undo_row.applied_version = annotation.version
        correction.undone_by = undo_row.id
        outcome.undo_correction_id = undo_row.id
        outcome.restored = before
        outcome.affected_quote_ids = [annotation.quote_id]
        resolve_review_items(session, quote_id=annotation.quote_id, correction_id=undo_row.id)
        session.flush()
        return outcome

    if correction.target_type is CorrectionTargetType.GAP:
        return _undo_gap(session, correction, before, after, outcome)

    # SCENE：merge / split 的撤销（按 quote_id 精确还原 speaker_id）
    scene = session.get(Scene, correction.target_id)
    if scene is None:
        raise ApiError.not_found("场景已不存在，无法撤销", scene_id=correction.target_id)
    if correction.applied_version is not None and scene.version != correction.applied_version:
        raise VersionConflict(
            entity="Scene",
            target_id=scene.id,
            expected=correction.applied_version,
            current=scene.version,
        )
    speaker_map = {key: value for key, value in (before.get("speaker_map") or {}).items()}
    if not speaker_map:
        raise ApiError.validation("该更正没有可还原的分组归属", correction_id=correction.id)
    undo_row = Correction(
        target_type=CorrectionTargetType.SCENE,
        target_id=correction.target_id,
        action=CorrectionAction.UNDO,
        before_json=json.dumps(after, ensure_ascii=False),
        after_json="{}",
        expected_version=scene.version,
        applied_version=None,
    )
    session.add(undo_row)
    session.flush()
    rows = list(session.scalars(
        select(Annotation).join(Quote, Quote.id == Annotation.quote_id)
        .where(Annotation.quote_id.in_(speaker_map)).order_by(Quote.start_cp, Quote.id)
    ))
    write_annotation_history(session, rows, correction_id=undo_row.id)
    move_annotations_to_scene(session, scene=scene, rows=rows, speaker_map=speaker_map)
    scene.version = int(scene.version) + 1
    session.flush()
    undo_row.after_json = json.dumps(
        {"speaker_map": speaker_map, "scene_version": scene.version},
        ensure_ascii=False,
    )
    undo_row.applied_version = scene.version
    correction.undone_by = undo_row.id
    outcome.undo_correction_id = undo_row.id
    outcome.restored = {"speaker_map": speaker_map}
    outcome.affected_quote_ids = [row.quote_id for row in rows]
    session.flush()
    return outcome


def undo_out(outcome: UndoOutcome, counts: ReviewItemCountsOut) -> UndoOut:
    return UndoOut(
        correction_id=outcome.correction_id,
        undo_correction_id=outcome.undo_correction_id,
        target_type=outcome.target_type,
        target_id=outcome.target_id,
        restored=outcome.restored,
        affected_quote_ids=list(outcome.affected_quote_ids),
        stale_quote_ids=list(outcome.stale_quote_ids),
        updated_review_counts=review_count_map(counts),
    )


def recheck_range(session: Session, *, quote: Quote, version: Any) -> dict[str, Any]:
    """局部复核的范围：优先当前场景（含前后文），其次章节，最后整本。

    只返回范围，不写数据库：是否真的调用模型由任务与预算决定。
    """

    from ..storage.models import Chapter

    annotation = session.execute(
        select(Annotation).where(Annotation.quote_id == quote.id)
    ).scalar_one_or_none()
    if annotation is not None and annotation.scene_id:
        scene = session.get(Scene, annotation.scene_id)
        if scene is not None:
            payload: dict[str, Any] = {"start_cp": scene.start_cp}
            if scene.end_cp is not None:
                payload["end_cp"] = scene.end_cp
            else:
                payload["end_cp"] = version.canonical_length_cp
            return payload
    if quote.chapter_id:
        chapter = session.get(Chapter, quote.chapter_id)
        if chapter is not None:
            return {"start_cp": chapter.start_cp, "end_cp": chapter.end_cp}
    return {"start_cp": 0, "end_cp": version.canonical_length_cp}
