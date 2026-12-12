"""Copy one immutable original into a new coordinate space, without replaying jobs."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from itertools import count

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..api.errors import ApiError
from ..characters.facts import read_identity_records
from ..domain.documents import MergeResult
from ..quotes.ids import gap_id_for, quote_id_for
from ..quotes.scanner import SCANNER_VERSION
from ..storage.base import new_id, utcnow
from ..storage.models import (
    Annotation,
    Book,
    BookCharacter,
    Bookmark,
    BookVersion,
    Chapter,
    ChapterCharacterRoster,
    ContentNode,
    Gap,
    IdentityRevision,
    Participant,
    PresentationHistoryBaseline,
    Quote,
    QuoteNormalization,
    ReviewItem,
    Scene,
    SceneMembership,
    SpeakerGroup,
    TextMapping,
)
from .service import insert_rows


def _json(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


@dataclass
class Volume:
    """An input version with its ordinal, text offset and registered image aliases."""

    source: Session
    book: Book
    version: BookVersion
    number: int
    title: str
    offset: int
    sample_cp: int
    sample: str
    images: dict[str, str] = field(default_factory=dict)


class VolumeCopy:
    def __init__(self, part: Volume, target: Session, version: BookVersion, result: MergeResult):
        self.part = part
        self.target = target
        self.version = version
        self.result = result
        self.ids: dict[str, str] = {}
        self.chapters = list(
            part.source.scalars(
                select(Chapter)
                .where(Chapter.book_version_id == part.version.id)
                .order_by(Chapter.ordinal)
            )
        )
        if not self.chapters:
            raise ApiError.validation("分卷还没有可阅读的章节")
        self.quote_ids = select(Quote.id).where(Quote.book_version_id == part.version.id)
        self.scene_ids = select(Scene.id).where(Scene.book_version_id == part.version.id)

    def _id(self, old: str | None) -> str | None:
        if old is None:
            return None
        if old not in self.ids:
            self.ids[old] = new_id()
        return self.ids[old]

    def _cp(self, cp: int | None) -> int | None:
        return None if cp is None else self.part.offset + cp

    def _rows(self, model, where=None, *, order=()):
        if where is None:
            where = model.book_version_id == self.part.version.id
        stmt = select(model.__table__).where(where).order_by(*order)
        return self.part.source.execute(stmt).yield_per(500)

    def _insert(self, model, rows):
        insert_rows(self.target, model.__table__, rows)

    def _tree(self, raw: str) -> str:
        if raw == "{}":
            return raw
        node = json.loads(raw)
        if node.get("resource_id"):
            image = self.part.images.get(node["resource_id"])
            if not image:
                raise ApiError.validation("正文引用的插图未登记，请核对原书")
            node["resource_id"] = image
        for ruby in node.get("ruby", ()):
            ruby["start_cp"] += self.part.offset
            ruby["end_cp"] += self.part.offset
        return _json(node)

    def document(self, toc: list[dict], mapping_ordinals: count) -> None:
        part = self.part
        self._insert(
            Chapter,
            (
                dict(
                    id=self._id(ch.id),
                    book_version_id=self.version.id,
                    ordinal=self.result.chapter_count + i,
                    title=self._chapter_title(ch, i),
                    source_href=ch.source_href,
                    start_cp=self._cp(ch.start_cp),
                    end_cp=self._cp(ch.end_cp),
                    dialogue_processed=ch.dialogue_processed,
                    processing_status_override=ch.processing_status_override,
                )
                for i, ch in enumerate(self.chapters)
            ),
        )
        self.result.chapter_count += len(self.chapters)
        self._toc(toc)
        chapter_ids = select(Chapter.id).where(Chapter.book_version_id == part.version.id)
        self._insert(
            ContentNode,
            (
                dict(
                    chapter_id=self._id(n.chapter_id),
                    node_id=n.node_id,
                    node_type=n.node_type,
                    ordinal=n.ordinal,
                    start_cp=self._cp(n.start_cp),
                    end_cp=self._cp(n.end_cp),
                    tree_json=self._tree(n.tree_json),
                )
                for n in self._rows(ContentNode, ContentNode.chapter_id.in_(chapter_ids))
            ),
        )
        self._insert(
            TextMapping,
            (
                dict(
                    book_version_id=self.version.id,
                    chapter_id=self._id(m.chapter_id),
                    node_id=m.node_id,
                    ordinal=next(mapping_ordinals),
                    canonical_start_cp=self._cp(m.canonical_start_cp),
                    canonical_end_cp=self._cp(m.canonical_end_cp),
                    source_href=m.source_href,
                    source_text_start_cp=m.source_text_start_cp,
                    source_text_end_cp=m.source_text_end_cp,
                    synthetic=m.synthetic,
                )
                for m in self._rows(TextMapping, order=(TextMapping.ordinal,))
            ),
        )

    def _chapter_title(self, chapter: Chapter, index: int) -> str:
        title = chapter.title or f"第 {index + 1} 节"
        combined = f"{self.part.title} · {title}"
        return combined if len(combined) <= 512 else title

    def _toc(self, toc: list[dict]) -> None:
        part = self.part
        root = f"volume-{part.number}"
        toc.append(
            dict(
                id=root,
                title=part.title,
                parent_id=None,
                chapter_id=self._id(self.chapters[0].id),
                target_cp=part.offset,
            )
        )
        entries = json.loads(part.version.toc_json or "[]")
        covered = {node["chapter_id"] for node in entries}
        # Insert unlisted plates before the next referenced chapter, without
        # changing the order of publisher entries, aliases or their children.
        before = {}
        pending = []
        for i, chapter in enumerate(self.chapters):
            if chapter.id in covered:
                if pending:
                    before[chapter.id] = pending
                    pending = []
                continue
            pending.append(
                dict(
                    id=f"{root}/chapter-{i}",
                    parent_id=root,
                    title=chapter.title or f"第 {i + 1} 节",
                    chapter_id=self._id(chapter.id),
                    target_cp=self._cp(chapter.start_cp),
                )
            )
        for node in entries:
            parent = node.get("parent_id")
            parent_id = f"{root}/{parent}" if parent else root
            for plate in before.pop(node["chapter_id"], ()):
                plate["parent_id"] = parent_id
                toc.append(plate)
            toc.append(
                dict(
                    id=f"{root}/{node['id']}",
                    parent_id=parent_id,
                    title=node["title"],
                    chapter_id=self._id(node["chapter_id"]),
                    target_cp=self._cp(node.get("target_cp")),
                )
            )
        toc.extend(pending)

    def bookmarks(self) -> None:
        part = self.part
        book = part.book
        cp = book.read_position_cp
        chapter = None
        if book.read_position_version_id == part.version.id:
            if book.read_position_chapter_id:
                chapter = next(
                    (
                        c
                        for c in self.chapters
                        if c.id == book.read_position_chapter_id and c.start_cp <= cp <= c.end_cp
                    ),
                    None,
                )
            elif cp == 0:
                chapter = self.chapters[0]
            else:
                chapter = next((c for c in self.chapters if c.start_cp <= cp < c.end_cp), None)
        resume = chapter is not None
        if resume:
            self.result.reading_positions += 1
        else:
            chapter = self.chapters[0]
            cp = chapter.start_cp
        self.target.add(
            Bookmark(
                book_id=self.version.book_id,
                book_version_id=self.version.id,
                chapter_id=self._id(chapter.id),
                position_cp=self._cp(cp),
                volume_number=part.number,
                created_at=utcnow(),
                excerpt=part.sample[: chapter.end_cp - cp] if cp == part.sample_cp else "",
                note="上次读到" if resume else "从卷首开始",
            )
        )
        chapters = {ch.id: ch for ch in self.chapters}
        for mark in self._rows(Bookmark):
            ch = chapters.get(mark.chapter_id)
            if ch is None or not ch.start_cp <= mark.position_cp <= ch.end_cp:
                self.result.warnings.append(f"第 {part.number} 卷有一处书签无法定位，已略过。")
                continue
            self.target.add(
                Bookmark(
                    book_id=self.version.book_id,
                    book_version_id=self.version.id,
                    chapter_id=self._id(mark.chapter_id),
                    position_cp=self._cp(mark.position_cp),
                    excerpt=mark.excerpt,
                    note=mark.note,
                )
            )
            self.result.copied_bookmarks += 1

    def quotes(self) -> None:
        part = self.part
        self._insert(
            QuoteNormalization,
            (
                dict(
                    book_version_id=self.version.id,
                    opening_cp=self._cp(n.opening_cp),
                    close_cp=self._cp(n.close_cp),
                    replacement=n.replacement,
                    source=n.source,
                    status=n.status,
                    original_text=n.original_text,
                    normalized_text=n.normalized_text,
                    reason=n.reason,
                )
                for n in self._rows(QuoteNormalization)
            ),
        )

        def quotes():
            # Parents precede nested children. A later rescan derives the same IDs.
            for q in self._rows(Quote, order=(Quote.start_cp,)):
                start, end = q.start_cp + part.offset, q.end_cp + part.offset
                key = quote_id_for(self.version.id, start, end, q.scanner_version)
                self.ids[q.id] = key
                yield dict(
                    id=key,
                    book_version_id=self.version.id,
                    chapter_id=self._id(q.chapter_id),
                    start_cp=start,
                    end_cp=end,
                    delimiter=q.delimiter,
                    nesting_depth=q.nesting_depth,
                    parent_quote_id=self._id(q.parent_quote_id),
                    utterance_id=self._id(q.utterance_id),
                    scanner_version=q.scanner_version,
                    kind_hint=q.kind_hint,
                    normalized=q.normalized,
                )

        def gaps():
            for g in self._rows(Gap):
                start, end = g.start_cp + part.offset, g.end_cp + part.offset
                key = gap_id_for(self.version.id, start, end, SCANNER_VERSION)
                self.ids[g.id] = key
                yield dict(
                    id=key,
                    book_version_id=self.version.id,
                    left_quote_id=self._id(g.left_quote_id),
                    right_quote_id=self._id(g.right_quote_id),
                    start_cp=start,
                    end_cp=end,
                    proposed_decision=g.proposed_decision,
                )

        self._insert(Quote, quotes())
        self._insert(Gap, gaps())

    def _history(self, raw: str) -> str:
        rows = json.loads(raw or "[]")
        for entry in rows:
            entry["cp"] += self.part.offset
            kind, _, key = entry["identity"].partition(":")
            entry["identity"] = f"{kind}:{self._id(key or kind)}"
        return _json(rows)

    def _references(self, raw: str) -> str:
        """Window-local evidence labels stay local. Only actual IDs are translated."""
        if raw in ("[]", "{}"):
            return raw
        return _json(
            [self.ids.get(ref, ref) if isinstance(ref, str) else ref for ref in json.loads(raw)]
        )

    def _facts(self, character: BookCharacter) -> str:
        try:
            records = read_identity_records(character, self.part.version)
        except ValueError:
            self.result.warnings.append(
                f"第 {self.part.number} 卷有一份人物证据无法核对，已略过该证据。"
            )
            return "[]"
        rows = []
        for record in records:
            row = record.model_dump(mode="json")
            row["canonical_sha256"] = self.version.canonical_sha256
            row["visible_from_cp"] += self.part.offset
            for link in row["identity_links"]:
                link["visible_from_cp"] += self.part.offset
                link["source_id"] = self._id(link["source_id"])
                link["target_id"] = self._id(link["target_id"])
            for span in row.get("evidence_spans", ()):
                span[0] += self.part.offset
                span[1] += self.part.offset
            rows.append(row)
        return _json(rows)

    def characters(self) -> None:
        def characters():
            for c in self.part.source.scalars(
                select(BookCharacter).where(
                    BookCharacter.book_version_id == self.part.version.id,
                )
            ):
                self.result.character_count += 1
                yield dict(
                    id=self._id(c.id),
                    book_version_id=self.version.id,
                    temp_key=f"volume:{self.part.number}:{self._id(c.id)}",
                    canonical_name=c.canonical_name,
                    aliases_json=c.aliases_json,
                    description=c.description,
                    source=c.source,
                    user_confirmed=c.user_confirmed,
                    name_locked=c.name_locked,
                    confirmation_source=c.confirmation_source,
                    first_seen_cp=self._cp(c.first_seen_cp or 0),
                    preferred_color_index=c.preferred_color_index,
                    presentation_history_json=self._history(c.presentation_history_json),
                    identity_facts_json=self._facts(c),
                )

        def rosters():
            for r in self._rows(ChapterCharacterRoster):
                candidates = json.loads(r.candidates_json)
                for candidate in candidates:
                    if candidate.get("character_id"):
                        candidate["character_id"] = self._id(candidate["character_id"])
                    if candidate.get("evidence_refs"):
                        candidate["evidence_refs"] = [
                            self.ids.get(ref, ref) for ref in candidate["evidence_refs"]
                        ]
                yield dict(
                    book_version_id=self.version.id,
                    chapter_id=self._id(r.chapter_id),
                    status=r.status,
                    candidates_json=_json(candidates),
                    confirmed_character_ids_json=self._references(r.confirmed_character_ids_json),
                    pov_character_id=self._id(r.pov_character_id),
                )

        self._insert(BookCharacter, characters())
        self._insert(ChapterCharacterRoster, rosters())

    def scenes(self) -> None:
        self._insert(
            Scene,
            (
                dict(
                    id=self._id(s.id),
                    book_version_id=self.version.id,
                    status=s.status,
                    start_cp=self._cp(s.start_cp),
                    end_cp=self._cp(s.end_cp),
                    version=s.version,
                )
                for s in self._rows(Scene)
            ),
        )
        self._insert(
            SceneMembership,
            (
                dict(
                    quote_id=self._id(m.quote_id),
                    scene_id=self._id(m.scene_id),
                    valid_from_revision=m.valid_from_revision,
                    valid_to_revision=m.valid_to_revision,
                )
                for m in self._rows(SceneMembership, SceneMembership.scene_id.in_(self.scene_ids))
            ),
        )

        def baselines():
            referenced = select(SpeakerGroup.presentation_baseline_id).where(
                SpeakerGroup.scene_id.in_(self.scene_ids),
            )
            for b in self._rows(
                PresentationHistoryBaseline, PresentationHistoryBaseline.id.in_(referenced)
            ):
                history = self._history(b.history_json)
                yield dict(
                    id=self._id(b.id),
                    book_version_id=self.version.id,
                    history_json=history,
                    digest=hashlib.sha256(history.encode()).hexdigest(),
                )

        self._insert(PresentationHistoryBaseline, baselines())
        self._insert(
            SpeakerGroup,
            (
                dict(
                    id=self._id(g.id),
                    scene_id=self._id(g.scene_id),
                    first_quote_id=self._id(g.first_quote_id),
                    display_label=g.display_label,
                    canonical_name=g.canonical_name,
                    description=g.description,
                    character_id=self._id(g.character_id),
                    evidence_refs_json=self._references(g.evidence_refs_json),
                    presentation_baseline_id=self._id(g.presentation_baseline_id),
                    presentation_history_json=self._history(g.presentation_history_json),
                )
                for g in self._rows(SpeakerGroup, SpeakerGroup.scene_id.in_(self.scene_ids))
            ),
        )
        self._insert(
            Participant,
            (
                dict(
                    scene_id=self._id(p.scene_id),
                    description=p.description,
                    mention_refs_json=self._references(p.mention_refs_json),
                    speaker_id=self._id(p.speaker_id),
                )
                for p in self._rows(Participant, Participant.scene_id.in_(self.scene_ids))
            ),
        )

    def annotations(self) -> None:
        def annotations():
            for a in self._rows(Annotation, Annotation.quote_id.in_(self.quote_ids)):
                self.result.annotation_count += 1
                yield dict(
                    quote_id=self._id(a.quote_id),
                    scene_id=self._id(a.scene_id),
                    kind=a.kind,
                    assignment=a.assignment,
                    basis=a.basis,
                    speaker_id=self._id(a.speaker_id),
                    status=a.status,
                    source=a.source,
                    evidence_refs_json=self._references(a.evidence_refs_json),
                    visible_from_cp=self._cp(a.visible_from_cp),
                    stale=a.stale,
                    user_locked=a.user_locked,
                    version=a.version,
                )

        def revisions():
            # The reader needs the inverse mapping before a reveal. Do not copy model
            # checkpoints or correction records belonging to another book.
            for rev in self._rows(
                IdentityRevision,
                IdentityRevision.scene_id.in_(self.scene_ids),
                order=(IdentityRevision.created_at, IdentityRevision.id),
            ):
                original = json.loads(rev.snapshot_json).get("revert") or {}
                revert = {
                    field: {self._id(k): self._id(v) for k, v in original.get(field, {}).items()}
                    for field in ("quotes", "groups")
                }
                yield dict(
                    scene_id=self._id(rev.scene_id),
                    operation=rev.operation,
                    input_ids_json=self._references(rev.input_ids_json),
                    output_ids_json=self._references(rev.output_ids_json),
                    snapshot_json=_json({"revert": revert}),
                    evidence_refs_json=self._references(rev.evidence_refs_json),
                    visible_from_cp=self._cp(rev.visible_from_cp),
                )

        def reviews():
            gap_ids = select(Gap.id).where(Gap.book_version_id == self.part.version.id)
            for condition in (
                ReviewItem.quote_id.in_(self.quote_ids),
                ReviewItem.gap_id.in_(gap_ids),
            ):
                for item in self._rows(ReviewItem, condition):
                    details = json.loads(item.candidates_json)
                    if isinstance(details, dict):
                        details.pop("correction_id", None)
                    yield dict(
                        target_type=item.target_type,
                        quote_id=self._id(item.quote_id),
                        gap_id=self._id(item.gap_id),
                        reason=item.reason,
                        candidates_json=_json(details),
                        queue_status=item.queue_status,
                        annotation_version=item.annotation_version,
                    )

        self._insert(Annotation, annotations())
        self._insert(IdentityRevision, revisions())
        self._insert(ReviewItem, reviews())
