"""Recover independent 1.0 labels only after normal format retries are exhausted."""

from collections import defaultdict, deque
from collections.abc import Mapping
from dataclasses import replace
from typing import TypeVar

from pydantic import ValidationError

from ..domain.enums import QuoteKind
from .errors import InvalidModelOutput
from .schemas import LlmOutput, NewSpeaker, QuoteLabel
from .validation import (
    LabelingTargets,
    ValidationReport,
    load_json_object,
    parse_and_validate,
    repair_declared_first_speakers,
    validate_output,
)

Row = TypeVar("Row", QuoteLabel, NewSpeaker)


def _unique_rows(items: object, key: str, model: type[Row]) -> dict[str, Row]:
    """A malformed duplicate still makes the first row ambiguous."""
    rows: dict[str, Row] = {}
    seen = set()
    if not isinstance(items, list):
        return rows
    for item in items:
        if not isinstance(item, Mapping) or not isinstance(ref := item.get(key), str):
            continue
        if ref in seen:
            rows.pop(ref, None)
            continue
        seen.add(ref)
        try:
            rows[ref] = model.model_validate(item)
        except ValidationError:
            continue
    return rows


def _scene_template(raw: Mapping, targets: LabelingTargets) -> LlmOutput | None:
    """Check scene boundaries independently before assigning any recovered label."""
    local_fields = {"labels", "new_speakers", "identity_proposals", "needs_context"}
    try:
        output = LlmOutput.model_validate(
            {key: value for key, value in raw.items() if key not in local_fields}
        )
    except ValidationError:
        return None

    evidence = set(targets.evidence_ids)
    if any(set(item.evidence_refs) - evidence
           for item in (*output.gap_decisions, *output.scene_updates)):
        return None
    starts = {scene.starts_at_quote_id: scene.temp_ref for scene in output.scene_updates}
    scene_ref = targets.scene_refs[0] if targets.scene_refs else "scene_current"
    for quote_id in targets.quote_ids:
        scene_ref = starts.get(quote_id, scene_ref)
        output.labels.append(
            QuoteLabel(quote_id=quote_id, scene_ref=scene_ref, kind=QuoteKind.UNKNOWN)
        )
    return output if validate_output(output, targets).ok else None


def recover_label_output(
    payload: object, targets: LabelingTargets,
) -> tuple[ValidationReport, dict[str, str], bool]:
    """Return the report, per-quote warnings and whether a partial result replaced the original.

    Discarding an extra row may require no per-quote warning. The last flag still
    prevents the caller from caching that partial result as a model response.
    """
    original = parse_and_validate(payload, targets)
    if original.ok:
        return original, {}, False
    try:
        raw = load_json_object(payload) if isinstance(payload, str) else payload
    except InvalidModelOutput:
        return original, {}, False
    if not isinstance(raw, Mapping) or (template := _scene_template(raw, targets)) is None:
        return original, {}, False

    rows = _unique_rows(raw.get("labels"), "quote_id", QuoteLabel)
    speakers = _unique_rows(raw.get("new_speakers"), "temp_ref", NewSpeaker)
    evidence = set(targets.evidence_ids)
    # A damaged response cannot supplement an existing identity or merge groups.
    candidate = template.model_copy(update={
        "labels": [rows[q] for q in targets.quote_ids if q in rows],
        "new_speakers": [
            person for ref, person in speakers.items()
            if ref not in targets.speaker_refs and not set(person.evidence_refs) - evidence
        ],
    })
    candidate, _ = repair_declared_first_speakers(candidate, targets)
    checked = validate_output(candidate, targets)
    # accepted_labels excludes invalid individual labels, but not invalid
    # declarations or use before creation. Quarantine the whole affected group.
    blocked = {issue.target_id for issue in checked.issues if issue.target_id}
    for issue in checked.issues:
        if issue.code == "speaker_used_before_creation":
            blocked.add(rows[issue.target_id].speaker_ref)
    declarations = {s.temp_ref: s for s in candidate.new_speakers if s.temp_ref not in blocked}
    valid = {label.quote_id: label for label in checked.accepted_labels
             if label.speaker_ref not in blocked}
    warnings = {
        q: "模型遗漏、重复返回了这句对白，或该句格式有误" if q not in rows
        else "模型返回的人物、场景或证据未通过校验，请核对归属"
        for q in targets.quote_ids if q not in valid
    }

    dependents = defaultdict(set)
    for q, label in valid.items():
        for proof in label.evidence_refs:
            dependents[proof].add(q)
        if speaker := declarations.get(label.speaker_ref):
            dependents[speaker.first_quote_id].add(q)
            for proof in speaker.evidence_refs:
                dependents[proof].add(q)
    pending = deque(warnings)
    while pending:
        for q in dependents[pending.popleft()]:
            if q not in warnings:
                warnings[q] = "人物依据依赖一条待确认结果，请核对归属"
                pending.append(q)
    if len(warnings) == len(targets.quote_ids):
        return original, {}, False

    template.labels = [
        row if row.quote_id in warnings else valid[row.quote_id] for row in template.labels
    ]
    used = {row.speaker_ref for row in template.labels}
    template.new_speakers = [speaker for ref, speaker in declarations.items() if ref in used]
    report = parse_and_validate(template, targets)
    if not report.ok:
        return original, {}, False
    notice = "已在本地逐句校验并保留有效结果，未采用人物合并或拆分建议。"
    return replace(report, warnings=(*report.warnings, notice)), warnings, True
