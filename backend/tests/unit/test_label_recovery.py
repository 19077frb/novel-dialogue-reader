"""1.0 final-attempt recovery keeps only independent, strictly validated labels."""

import json
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest

from ndr.domain.enums import Assignment, QuoteKind
from ndr.llm.label_recovery import recover_label_output
from ndr.llm.validation import LabelingTargets, parse_and_validate
from ndr.scenes.runner import _restore_output_references

TARGETS = LabelingTargets(
    quote_ids=("q1", "q2", "q3", "q4"), gap_ids=("g",), speaker_refs=("S1",),
    evidence_ids=("q1", "g", "q2", "q3", "q4"), require_display_names=True,
)


def _label(q, ref="S1", **changes):
    return {
        "quote_id": q, "scene_ref": "scene_current", "kind": "speech", "assignment": "EXISTING",
        "speaker_ref": ref, "basis": "DIRECT", "evidence_refs": ["g"], **changes,
    }


def _speaker(**changes):
    return {
        "temp_ref": "n", "scene_ref": "scene_current", "first_quote_id": "q1",
        "description": "敲门的人", "name": "小林", "evidence_refs": ["g"], **changes,
    }


def test_bad_duplicate_missing_and_invalid_rows_are_unknown_without_invented_evidence():
    raw = {
        "labels": [_label("q4"), _label("q1"), {"quote_id": "q1"}, _label("q2", basis=[]),
                   _label("not-sent"), 12, {"quote_id": []}],
        "identity_proposals": [{"operation": "MERGE", "input_refs": ["S1", "S2"]}],
    }
    before = deepcopy(raw)
    report, warnings, recovered = recover_label_output(raw, TARGETS)
    assert raw == before and not parse_and_validate(raw, TARGETS).ok
    assert recovered and report.ok and report.warnings and set(warnings) == {"q1", "q2", "q3"}
    assert [row.quote_id for row in report.accepted_labels] == list(TARGETS.quote_ids)
    assert not report.output.identity_proposals and not report.output.new_speakers
    for row in report.accepted_labels[:-1]:
        assert row.kind is QuoteKind.UNKNOWN and row.assignment is row.speaker_ref is None
        assert row.speaker_name is None and not row.evidence_refs
    assert report.accepted_labels[-1].speaker_ref == "S1"
    assert parse_and_validate(report.output, TARGETS).ok


@pytest.mark.parametrize("declarations", [
    [_speaker(name="")], [_speaker(), {"temp_ref": "n"}], [_speaker(character_id="invented")],
    [_speaker(evidence_refs=["not-sent"])], [_speaker(first_quote_id="q2")], 1,
])
def test_bad_identity_disables_its_group_and_dependent_but_not_an_independent_row(declarations):
    raw = {
        "new_speakers": declarations,
        "labels": [_label("q1", "n", assignment="NEW"), _label("q2", "n"),
                   _label("q3", evidence_refs=["q2"]), _label("q4"), None],
    }
    report, warnings, recovered = recover_label_output(raw, TARGETS)
    assert recovered and report.ok and set(warnings) == {"q1", "q2", "q3"}
    assert not report.output.new_speakers and report.output.labels[-1].speaker_ref == "S1"


def test_valid_temporary_speaker_keeps_explicit_first_use_repair_in_document_order():
    raw = {"new_speakers": [_speaker()], "labels": [_label("q2", "n"), _label("q1", "n")]}
    report, warnings, recovered = recover_label_output(json.dumps(raw), TARGETS)
    assert recovered and report.ok and set(warnings) == {"q3", "q4"}
    assert [s.temp_ref for s in report.output.new_speakers] == ["n"]
    assert [row.assignment for row in report.accepted_labels[:2]] == [Assignment.NEW, Assignment.EXISTING]


def test_broken_scene_reference_does_not_move_an_old_speaker_across_a_valid_break():
    raw = {
        "scene_updates": [{"temp_ref": "next", "after_gap_id": "g", "starts_at_quote_id": "q2"}],
        "gap_decisions": [{"gap_id": "g", "decision": "BREAK"}],
        "labels": [_label("q1"), _label("q2", scene_ref="next")],
    }
    report, warnings, recovered = recover_label_output(raw, TARGETS)
    assert recovered and report.ok and set(warnings) == {"q2", "q3", "q4"}
    assert all(row.scene_ref == "next" and row.kind is QuoteKind.UNKNOWN
               for row in report.accepted_labels[1:])


@pytest.mark.parametrize("raw", [
    "not JSON", None, [], {"labels": False}, {"labels": [_label("q1", "invented")]},
    {"schema_version": "1.1", "labels": [_label("q1")]},
    {"labels": [_label("q1")], "gap_decisions": [{"gap_id": "g", "decision": "BREAK"}]},
    {"labels": [_label("q1")], "scene_updates": [False]},
])
def test_invalid_envelope_or_no_valid_rows_returns_the_original_failure(raw):
    original = parse_and_validate(raw, TARGETS)
    assert not original.ok and recover_label_output(raw, TARGETS) == (original, {}, False)


def test_discarding_a_surplus_row_is_partial_even_without_a_quote_warning():
    raw = {"labels": [_label(q) for q in TARGETS.quote_ids] + [_label("not-a-target")]}
    report, warnings, recovered = recover_label_output(raw, TARGETS)
    assert report.ok and recovered and not warnings
    assert [row.quote_id for row in report.accepted_labels] == list(TARGETS.quote_ids)


def test_singleton_fields_round_trip_without_recovery_or_changes_to_original_receipt():
    gap = SimpleNamespace(fragment_id="g", kind=SimpleNamespace(value="inner_gap"),
                          start_cp=0, end_cp=10)
    quote = SimpleNamespace(fragment_id="q1", kind=SimpleNamespace(value="target_quote"),
                            start_cp=10, end_cp=20)
    window = SimpleNamespace(target_quote_ids=("q1",), fragments=(gap, quote))
    raw = {
        "scene_updates": {"temp_ref": "next", "after_gap_id": "G1", "starts_at_quote_id": "Q1"},
        "gap_decisions": {"gap_id": "G1", "decision": "BREAK", "evidence_refs": "G1"},
        "new_speakers": _speaker(scene_ref="next", first_quote_id="Q1", evidence_refs="G1"),
        "labels": _label("Q1", "n", scene_ref="next", evidence_refs="G1"),
    }
    before = deepcopy(raw)
    restored = _restore_output_references(raw, window)
    assert raw == before and restored.pop("_reference_repairs")
    targets = replace(TARGETS, quote_ids=("q1",), evidence_ids=("g", "q1"))
    report, warnings, recovered = recover_label_output(restored, targets)
    assert report.ok and not recovered and not warnings
    assert report.accepted_labels[0].assignment is Assignment.NEW
    assert report.output.new_speakers[0].evidence_refs == ["g"]
    assert report.accepted_labels[0].evidence_refs == ["g"]


@pytest.mark.parametrize("bad", [
    {"identity_proposals": [{"operation": "MERGE", "input_refs": ["S1", "S2"]}]},
    {"new_speakers": _speaker(evidence_refs="not-sent")},
    {"new_speakers": [_speaker(evidence_refs=[{}])]},
    {"labels": None}, {"scene_updates": None}, {"new_speakers": None},
])
def test_wrapping_never_upgrades_identity_operations_bad_evidence_or_null(bad):
    window = SimpleNamespace(target_quote_ids=("q1",), fragments=())
    raw = {"labels": _label("Q1", evidence_refs="Q1"), **bad}
    restored = _restore_output_references(raw, window)
    assert not parse_and_validate(restored, replace(TARGETS, quote_ids=("q1",))).ok
    for key in bad:
        assert restored[key] == raw[key]


@pytest.mark.parametrize("key", ["scene_updates", "gap_decisions", "new_speakers", "identity_proposals"])
def test_bad_collection_does_not_prevent_restoring_label_references(key):
    window = SimpleNamespace(target_quote_ids=("stable",), fragments=())
    raw = {key: 42, "labels": [{"quote_id": "Q1"}]}
    restored = _restore_output_references(raw, window)
    assert restored[key] == 42 and restored["labels"][0]["quote_id"] == "stable"
    assert raw["labels"][0]["quote_id"] == "Q1"


def test_unhashable_gap_ids_do_not_crash_deferred_break_repair():
    gap = SimpleNamespace(fragment_id="tail", kind=SimpleNamespace(value="outer_gap"),
                          start_cp=10, end_cp=20)
    window = SimpleNamespace(target_quote_ids=("q1",), fragments=(gap,))
    raw = {
        "scene_updates": [{"temp_ref": "next", "after_gap_id": "G1", "starts_at_quote_id": "G1"},
                          {"after_gap_id": []}],
        "gap_decisions": [{"gap_id": "G1", "decision": "BREAK"}, {"gap_id": {}}],
    }
    restored = _restore_output_references(raw, window)
    assert restored["scene_updates"] == [{"after_gap_id": []}]
    assert restored["gap_decisions"][-1] == {"gap_id": {}}
