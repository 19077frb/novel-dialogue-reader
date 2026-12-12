"""待确认队列与对白详情。

- `review_items` 的目标恰好一种（quote 或 gap），同一个目标 + 原因只有一条当前项。
- 用户主动标记（`POST /api/quotes/{id}/review-items`）是幂等的：已解决的项目会被重新打开。
- 详情接口对**任何候选对白**都可用，不要求它已经在队列里。
"""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping
from typing import Any

from sqlalchemy import and_, case, func, literal, select
from sqlalchemy.orm import Session

from ..api.errors import ApiError
from ..domain.corrections import (
    AnnotationStateOut,
    ReviewItemCountsOut,
    ReviewItemDetailOut,
    ReviewItemOut,
    SceneGroupRefOut,
    SceneRefOut,
)
from ..domain.enums import ErrorCode, QuoteKind, ReviewQueueStatus, ReviewReason
from ..domain.quotes import QuoteDetailOut
from ..json_values import json_object
from ..storage.models import Annotation, Gap, Quote, ReviewItem, Scene, SpeakerGroup
from .invalidator import upsert_review_item
from .scenes import label_map_for_scene


def annotation_out(annotation: Annotation, label_map: Mapping[str, str]) -> AnnotationStateOut:
    return AnnotationStateOut(
        quote_id=annotation.quote_id,
        scene_id=annotation.scene_id,
        kind=annotation.kind,
        assignment=annotation.assignment,
        basis=annotation.basis,
        speaker_group_id=annotation.speaker_id,
        label=label_map.get(annotation.speaker_id or ""),
        status=annotation.status,
        source=annotation.source,
        stale=annotation.stale,
        user_locked=annotation.user_locked,
        visible_from_cp=annotation.visible_from_cp,
        version=annotation.version,
        updated_at=annotation.updated_at.isoformat() if annotation.updated_at else None,
    )


def scene_ref_out(scene: Scene) -> dict[str, Any]:
    return {
        "scene_id": scene.id,
        "status": scene.status.value,
        "start_cp": scene.start_cp,
        "end_cp": scene.end_cp,
        "version": scene.version,
    }


def review_item_out(
    item: ReviewItem, *, target_text: str = "", kind: QuoteKind | None = None,
    chapter_id: str | None = None,
) -> ReviewItemOut:
    reason = item.reason
    data = json_object(item.candidates_json)
    if item.queue_status is not ReviewQueueStatus.RESOLVED:
        if reason is ReviewReason.LOW_CONFIDENCE and data.get("reason") == "unknown_quote_kind":
            reason = ReviewReason.UNKNOWN_QUOTE_KIND
        elif (reason is ReviewReason.LOW_CONFIDENCE
              and data.get("reason") == "unapproved_expression_owner"):
            reason = ReviewReason.AMBIGUOUS_SPEAKER
        elif (reason is ReviewReason.UNKNOWN_SPEAKER and kind is QuoteKind.QUOTATION
              and data.get("reason") == "insufficient_evidence"):
            reason = ReviewReason.UNKNOWN_QUOTE_SOURCE
    return ReviewItemOut(
        id=item.id,
        target_type=item.target_type,
        quote_id=item.quote_id,
        gap_id=item.gap_id,
        target_text=target_text,
        reason=reason,
        queue_status=item.queue_status,
        candidates=data,
        chapter_id=chapter_id,
        annotation_version=item.annotation_version,
        resolved_by_correction_id=item.resolved_by_correction_id,
        version=item.version,
        created_at=item.created_at.isoformat(),
        updated_at=item.updated_at.isoformat(),
    )


def _version_rows(stmt, book_version_id: str):
    """The target constraint makes the two indexed branches disjoint."""
    quotes = stmt.join(Quote, Quote.id == ReviewItem.quote_id).where(
        Quote.book_version_id == book_version_id,
    )
    gaps = stmt.join(Gap, Gap.id == ReviewItem.gap_id).where(
        Gap.book_version_id == book_version_id,
    )
    return quotes.union_all(gaps)


def _display_reason():
    # Match the read-only compatibility mapping in review_item_out; no per-row reads.
    data = case((func.json_valid(ReviewItem.candidates_json), ReviewItem.candidates_json),
                else_="{}")
    cause = func.json_extract(data, "$.reason")
    active = ReviewItem.queue_status != ReviewQueueStatus.RESOLVED
    return case(
        (and_(active, ReviewItem.reason == ReviewReason.LOW_CONFIDENCE,
              cause == "unknown_quote_kind"), ReviewReason.UNKNOWN_QUOTE_KIND.value),
        (and_(active, ReviewItem.reason == ReviewReason.LOW_CONFIDENCE,
              cause == "unapproved_expression_owner"), ReviewReason.AMBIGUOUS_SPEAKER.value),
        (and_(active, ReviewItem.reason == ReviewReason.UNKNOWN_SPEAKER,
              Annotation.kind == QuoteKind.QUOTATION, cause == "insufficient_evidence"),
         ReviewReason.UNKNOWN_QUOTE_SOURCE.value),
        else_=ReviewItem.reason,
    )


def review_counts(session: Session, book_version_id: str) -> ReviewItemCountsOut:
    # Keep large candidate payloads inside SQLite. A target may have several
    # reasons, even with different statuses, so the three totals are independent.
    rows = select(
        ReviewItem.queue_status.label("status"),
        _display_reason().label("reason"),
        case(
            (ReviewItem.quote_id.is_not(None), "q" + ReviewItem.quote_id),
            else_="g" + ReviewItem.gap_id,
        ).label("target"),
    ).select_from(ReviewItem).outerjoin(Annotation, Annotation.quote_id == ReviewItem.quote_id)
    scope = _version_rows(rows, book_version_id).cte()
    target_count = func.count(func.distinct(scope.c.target))
    statuses = select(
        literal("status"), scope.c.status, func.count(), target_count,
    ).group_by(scope.c.status)
    reasons = select(literal("reason"), scope.c.reason, func.count(), 0).group_by(scope.c.reason)
    totals = select(literal("total"), None, func.count(), target_count).select_from(scope)
    counts = ReviewItemCountsOut(total=0)
    # Start with NULL so SQLAlchemy does not coerce reason keys to the status enum.
    for group, key, count, targets in session.execute(totals.union_all(statuses, reasons)):
        if group == "total":
            counts.total, counts.targets_total = count, targets
        elif group == "status":
            counts.by_status[key] = count
            counts.targets_by_status[key] = targets
        else:
            counts.by_reason[key] = count
    return counts


def get_review_item_or_404(session: Session, item_id: str) -> ReviewItem:
    item = session.get(ReviewItem, item_id)
    if item is None:
        raise ApiError.not_found("待确认项不存在", review_item_id=item_id)
    return item


def list_review_items(
    session: Session,
    *,
    book_version_id: str,
    chapter_id: str | None = None,
    scene_id: str | None = None,
    reason: ReviewReason | None = None,
    queue_status: ReviewQueueStatus | None = None,
    limit: int = 100,
    cursor: str | None = None,
    canonical_text: str = "",
) -> tuple[list[ReviewItemOut], str | None]:
    from ..api.pagination import chronological_cursor, encode_cursor

    scope = _version_rows(
        select(ReviewItem.id, ReviewItem.queue_status, ReviewItem.created_at), book_version_id,
    ).cte()
    # Keep the status predicate from starting a scan of other books' reviews.
    if sqlite3.sqlite_version_info >= (3, 35):
        scope = scope.prefix_with("MATERIALIZED")
    page = select(scope.c.id, scope.c.created_at)
    if queue_status is not None:
        page = page.where(scope.c.queue_status == queue_status)
    if cursor:
        page = page.where(chronological_cursor(session, scope.c, cursor))
    page = page.order_by(scope.c.created_at, scope.c.id)
    if not (chapter_id or scene_id or reason):
        # The common queue needs no text or JSON to decide which IDs fit the page.
        page = page.limit(limit + 1)
    page = page.subquery()
    stmt = (
        select(
            ReviewItem,
            func.coalesce(Gap.start_cp, Quote.start_cp),
            func.coalesce(Gap.end_cp, Quote.end_cp),
            Annotation.kind,
            Quote.chapter_id,
        )
        .select_from(ReviewItem)
        .join(page, page.c.id == ReviewItem.id)
        .outerjoin(Gap, ReviewItem.gap_id == Gap.id)
        .outerjoin(Quote, and_(
            Quote.id == func.coalesce(ReviewItem.quote_id, Gap.right_quote_id),
            Quote.book_version_id == book_version_id,
        ))
        .outerjoin(Annotation, Annotation.quote_id == ReviewItem.quote_id)
    )
    if chapter_id:
        stmt = stmt.where(Quote.chapter_id == chapter_id)
    if scene_id:
        stmt = stmt.where(Annotation.scene_id == scene_id)
    if reason is not None:
        stmt = stmt.where(_display_reason() == reason.value)
    stmt = stmt.order_by(page.c.created_at, page.c.id).limit(limit + 1)
    rows = list(session.execute(stmt))
    has_more = len(rows) > limit
    rows = rows[:limit]
    items = [
        review_item_out(row, target_text=canonical_text[start:end] if start is not None else "",
                        kind=kind, chapter_id=chapter)
        for row, start, end, kind, chapter in rows
    ]
    next_cursor = (
        encode_cursor([rows[-1][0].created_at.isoformat(), rows[-1][0].id])
        if has_more and rows
        else None
    )
    return items, next_cursor


def review_item_detail(
    session: Session, *, item: ReviewItem, canonical_text: str
) -> ReviewItemDetailOut:
    annotation: Annotation | None = None
    scene: Scene | None = None
    target = session.get(Quote, item.quote_id) if item.quote_id else session.get(Gap, item.gap_id)
    if target is None:
        raise ApiError.not_found("待确认项的目标已不存在", review_item_id=item.id)
    left_version = None
    if isinstance(target, Quote):
        annotation = session.scalar(select(Annotation).where(Annotation.quote_id == target.id))
        if annotation is not None and annotation.scene_id:
            scene = session.get(Scene, annotation.scene_id)
    else:
        left_version = session.scalar(
            select(Scene.version).join(Annotation, Annotation.scene_id == Scene.id)
            .where(Annotation.quote_id == target.left_quote_id,
                   Scene.book_version_id == target.book_version_id)
        )
    context_before = canonical_text[max(0, target.start_cp - 120) : target.start_cp]
    context_after = canonical_text[target.end_cp : target.end_cp + 120]
    label_map = label_map_for_scene(session, scene.id) if scene is not None else {}
    return ReviewItemDetailOut(
        item=review_item_out(item, target_text=canonical_text[target.start_cp : target.end_cp],
                             kind=annotation.kind if annotation else None),
        gap_decision=target.proposed_decision if isinstance(target, Gap) else None,
        left_scene_version=left_version,
        annotation=annotation_out(annotation, label_map) if annotation is not None else None,
        scene=scene_ref_out(scene) if scene is not None else None,
        context_before=context_before,
        context_after=context_after,
        allowed_actions=(
            ["assign_existing", "create_speaker", "set_kind", "mark_unknown"]
            if item.quote_id
            else ["set_gap_decision"]
        ),
    )


def flag_review_item(
    session: Session,
    *,
    quote_id: str | None = None,
    gap_id: str | None = None,
    reason: ReviewReason = ReviewReason.USER_FLAGGED,
    note: str = "",
) -> ReviewItem:
    """用户主动标记问题（幂等）：同一个目标 + 原因只有一条当前项。"""

    if quote_id is None and gap_id is None:
        raise ApiError.not_found("标记目标不存在")
    if quote_id is not None and session.get(Quote, quote_id) is None:
        raise ApiError.not_found("候选对白不存在", quote_id=quote_id)
    if gap_id is not None and session.get(Gap, gap_id) is None:
        raise ApiError.not_found("Gap 不存在", gap_id=gap_id)
    annotation = (
        session.execute(
            select(Annotation).where(Annotation.quote_id == quote_id)
        ).scalar_one_or_none()
        if quote_id
        else None
    )
    return upsert_review_item(
        session,
        quote_id=quote_id,
        gap_id=gap_id,
        reason=reason,
        candidates={"note": note, "flagged_by": "user"},
        annotation_version=annotation.version if annotation is not None else None,
    )


def defer_review_item(session: Session, *, item: ReviewItem, note: str = "") -> ReviewItemOut:
    if item.queue_status is ReviewQueueStatus.RESOLVED:
        raise ApiError(
            ErrorCode.RESOURCE_CONFLICT,
            "已解决的待确认项不能只做延后",
            details={"review_item_id": item.id, "queue_status": item.queue_status.value},
            status_code=409,
        )
    if note:
        candidates = json_object(item.candidates_json)
        candidates["defer_note"] = note
        item.candidates_json = json.dumps(candidates, ensure_ascii=False)
    item.queue_status = ReviewQueueStatus.DEFERRED
    session.flush()
    annotation = session.scalar(select(Annotation).where(Annotation.quote_id == item.quote_id))
    return review_item_out(item, kind=annotation.kind if annotation else None)


def build_quote_detail(
    session: Session,
    settings: Any,
    version: Any,
    quote_id: str,
    *,
    context_window_cp: int = 120,
) -> QuoteDetailOut:
    """普通对白详情：任何候选都能取，不要求它已经在待确认队列里。

    在候选对白与前置 Gap 的上下文之上补充：当前标注投影、所属场景、已有待确认项、可用的分组编号。
    """

    from ..quotes.service import get_quote_detail

    detail: QuoteDetailOut = get_quote_detail(
        session, settings, version, quote_id, context_window_cp=context_window_cp
    )
    annotation = session.execute(
        select(Annotation).where(Annotation.quote_id == quote_id)
    ).scalar_one_or_none()
    scene = session.get(Scene, annotation.scene_id) if annotation and annotation.scene_id else None
    label_map = label_map_for_scene(session, scene.id) if scene is not None else {}
    items = list(
        session.execute(
            select(ReviewItem)
            .where(ReviewItem.quote_id == quote_id)
            .order_by(ReviewItem.created_at)
        ).scalars()
    )
    detail.annotation = annotation_out(annotation, label_map) if annotation is not None else None
    detail.scene = SceneRefOut(**scene_ref_out(scene)) if scene is not None else None
    detail.review_items = [review_item_out(item, kind=annotation.kind if annotation else None)
                           for item in items]
    detail.can_correct = True
    detail.scene_groups = (
        [
            SceneGroupRefOut(
                group_id=group.id,
                label=group.display_label,
                canonical_name=(group.canonical_name or "").strip() or None,
                description=(group.description or "").strip(),
            )
            for group in session.execute(
                select(SpeakerGroup)
                .where(SpeakerGroup.scene_id == scene.id)
                .order_by(SpeakerGroup.display_label)
            ).scalars()
        ]
        if scene is not None
        else []
    )
    return detail


def review_count_map(counts: ReviewItemCountsOut) -> dict[str, int]:
    """给更正响应用的扁平计数：状态值、原因值与 total（键集合天然不重叠）。"""

    return {**counts.by_status, **counts.by_reason, "total": counts.total}
