"""场景归属调整。

Gap 更正会改变场景边界：BREAK 之后的引语要移入新场景，CONTINUE/UPDATE 则可能把
被模型错误切开的两段合成一个场景。这里只做**归属与编号**的结构调整：

- 移动时按新场景内的首次发言顺序重建分组（编号只在场景内有意义）。
- 旧分组行保留（可能变成空分组），历史与 `scene_memberships` 都不删除。
- 撤销时用记录下来的原 speaker_id 精确还原，不重新编号。
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from itertools import count

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..domain.enums import SceneStatus
from ..storage.base import new_id
from ..storage.models import Annotation, Quote, Scene, SceneMembership, SpeakerGroup


def ensure_scene_for_quote(session: Session, *, book_version_id: str, quote: Quote) -> Scene:
    """找到包含该位置的场景；没有就新建一个（用户可以先更正未处理的对白）。"""

    # Persisted membership is authoritative. Independently processed ranges can
    # leave overlapping open scenes; their SQL/index order must not reassign a quote.
    scene_id = session.scalar(select(Annotation.scene_id).where(Annotation.quote_id == quote.id))
    if scene_id:
        assigned = session.get(Scene, scene_id)
        if assigned is not None and assigned.book_version_id == book_version_id:
            return assigned
    rows = session.execute(
        select(Scene)
        .where(Scene.book_version_id == book_version_id, Scene.start_cp <= quote.start_cp)
        .order_by(Scene.start_cp.desc())
    ).scalars()
    for scene in rows:
        if scene.end_cp is None or scene.end_cp > quote.start_cp:
            return scene
    created = Scene(
        book_version_id=book_version_id,
        start_cp=quote.start_cp,
        end_cp=None,
        status=SceneStatus.OPEN,
    )
    session.add(created)
    session.flush()
    return created


def _available_labels(session: Session, scene_id: str) -> Iterator[str]:
    used = set(session.scalars(
        select(SpeakerGroup.display_label).where(SpeakerGroup.scene_id == scene_id)
    ))
    return (f"S{i}" for i in count(1) if f"S{i}" not in used)


def next_display_label(session: Session, scene_id: str) -> str:
    return next(_available_labels(session, scene_id))


def quote_order(session: Session, quote_ids: list[str]) -> list[str]:
    """按原文位置排序的 quote_id（场景编号依赖首次发言顺序）。"""
    return list(session.scalars(
        select(Quote.id).where(Quote.id.in_(quote_ids)).order_by(Quote.start_cp, Quote.id)
    ))


def _copy_groups(
    session: Session, scene: Scene, rows: list[Annotation],
) -> dict[str, str]:
    """按首次发言顺序，每个原组只建一个新组。不同组不按显示名称归并。"""
    ids = {row.speaker_id for row in rows if row.speaker_id}
    sources = {g.id: g for g in session.scalars(
        select(SpeakerGroup).where(SpeakerGroup.id.in_(ids))
    )}
    labels = _available_labels(session, scene.id)
    copied: dict[str, str] = {}
    for row in rows:
        if not row.speaker_id or row.speaker_id in copied:
            continue
        old = sources[row.speaker_id]
        new = SpeakerGroup(
            id=new_id(), scene_id=scene.id, first_quote_id=row.quote_id,
            display_label=next(labels), evidence_refs_json=old.evidence_refs_json,
            canonical_name=old.canonical_name, description=old.description,
            character_id=old.character_id,
            presentation_baseline_id=old.presentation_baseline_id,
            _presentation_history_json=old._presentation_history_json,
        )
        session.add(new)
        copied[old.id] = new.id
    session.flush()
    return copied


def move_annotations_to_scene(
    session: Session, *, scene: Scene, rows: list[Annotation],
    speaker_map: Mapping[str, str | None] | None = None,
) -> list[str]:
    """正向按原文顺序复制组，撤销按原 ID 复原组。只追加成员历史。"""
    copied = _copy_groups(session, scene, rows) if speaker_map is None else {}
    changing = [row for row in rows if row.scene_id != scene.id]
    memberships = {
        (m.quote_id, m.scene_id): m
        for m in session.scalars(select(SceneMembership).where(
            SceneMembership.quote_id.in_([row.quote_id for row in changing]),
            SceneMembership.valid_to_revision.is_(None),
        ))
    }
    versions = dict(session.execute(
        select(Scene.id, Scene.version).where(Scene.id.in_({row.scene_id for row in changing}))
    ).all())
    for row in changing:
        previous = memberships.get((row.quote_id, row.scene_id))
        if previous:
            previous.valid_to_revision = versions[row.scene_id]
        if (row.quote_id, scene.id) not in memberships:
            session.add(SceneMembership(
                quote_id=row.quote_id, scene_id=scene.id, valid_from_revision=scene.version,
            ))
    for row in rows:
        row.scene_id = scene.id
        if speaker_map is not None:
            row.speaker_id = speaker_map[row.quote_id]
        elif row.speaker_id:
            row.speaker_id = copied[row.speaker_id]
        row.version += 1
    session.flush()
    return list(copied.values())


def ensure_membership(session: Session, *, quote_id: str, scene_id: str, revision: int) -> None:
    row = session.execute(
        select(SceneMembership).where(
            SceneMembership.quote_id == quote_id,
            SceneMembership.scene_id == scene_id,
            SceneMembership.valid_to_revision.is_(None),
        )
    ).scalar_one_or_none()
    if row is not None:
        return
    session.add(SceneMembership(quote_id=quote_id, scene_id=scene_id, valid_from_revision=revision))


def label_map_for_scene(session: Session, scene_id: str) -> dict[str, str]:
    return {
        row.id: row.display_label
        for row in session.execute(
            select(SpeakerGroup).where(SpeakerGroup.scene_id == scene_id)
        ).scalars()
    }
