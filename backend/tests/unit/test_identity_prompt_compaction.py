"""Authored identity fixtures; no network or user data mutation."""

import json
from copy import deepcopy
from dataclasses import asdict, replace

import pytest

from ndr.characters.prompt_catalog import (
    IDENTITY_PROMPT_VERSION,
    MAX_RELATIONS,
    RELATION_TOKENS,
    check_version,
    compact_catalog,
)
from ndr.context.budget import estimate_tokens
from ndr.llm.prompts import build_labeling_messages, build_roster_messages
from ndr.llm.prompts.transport import compact_schema
from ndr.scenes.runner import _messages_for
from ndr.storage.cache import fingerprint
from unit.test_production_expression_task import fixture


def test_duplicate_history_is_bounded_without_mutating_original():
    person = {"character_id": "c", "name": "林舟", "aliases": ["小舟"],
              "description": "书店店员", "name_locked": True,
              "identity_records": [{"kind": "name", "value": "林舟", "source": "model",
                                    "source_ref": str(i), "evidence_spans": [[i, i+1]]}
                                   for i in range(1000)],
              "relations": [{"value": "许晴的朋友", "source_ref": str(i)} for i in range(1000)]}
    saved = deepcopy(person)
    output = compact_catalog([person])[0]
    assert person == saved
    assert output["aliases"] == person["aliases"] and output["name_locked"] is True
    assert output["description"] == person["description"]
    assert len(output["identity_records"]) == 1 and len(output["relations"]) == 1
    assert len(json.dumps(output)) < len(json.dumps(person)) / 100


def test_relations_prefer_context_and_preserve_complete_values_within_budget():
    people = [{"name": "林舟", "relations": [{"value": f"旧友{i}的朋友"} for i in range(20)]
               + [{"value": "许晴的邻居"}, {"value": "很长" * 1000}]},
              {"name": "许晴", "aliases": []}]
    result = compact_catalog(people, context="许晴正在讲话")[0]
    assert result["relations"][0]["value"] == "许晴的邻居"
    assert len(result["relations"]) == MAX_RELATIONS
    assert sum(estimate_tokens(x["value"]) + 8 for x in result["relations"]) <= RELATION_TOKENS
    assert all(x["value"] in {r["value"] for r in people[0]["relations"]} for x in result["relations"])


def test_field_edits_have_sources_not_duplicate_values_or_literal_evidence():
    records = [{"name": "林舟", "description": "店员", "aliases": ["小舟"],
                "identity_records": [
                    {"kind": "name", "value": "林舟", "source": s} for s in ("model", "user")
                ] + [{"kind": "profile_update", "field": "name", "value": "林舟", "source": "user"}]}]
    result = compact_catalog(records)[0]
    assert len(result["identity_records"]) == 2
    assert result["field_sources"] == {"name": "user"}
    assert "evidence_spans" not in json.dumps(result)


def test_new_transport_preserves_local_profiles_and_initial_visibility():
    from ndr.llm.expression_task import build_production_expression_task

    _, _, window, state = fixture()
    old = build_production_expression_task(window, state)
    new = replace(old, identity_prompt_version=IDENTITY_PROMPT_VERSION)
    local = deepcopy(new.effective_profiles)
    data = json.loads(new.messages()[1]["content"])
    assert new.effective_profiles == local == old.effective_profiles
    assert data["candidates"] == json.loads(old.messages()[1]["content"])["candidates"]
    profile = data["effective_identity_profiles"][0]
    assert profile["character_id"] == data["candidates"][0]["id"]
    assert "canonical_name" not in profile and "description" not in profile
    assert profile["field_sources"] == {"name": "user", "aliases": "user", "description": "user"}
    assert "未来姓名" not in json.dumps(data, ensure_ascii=False)
    assert new.fingerprint() != old.fingerprint()
    # Reproduce the historical dataclass fingerprint with no newly introduced field.
    from ndr.evaluation.compact import COMPILER_VERSION, PROMPT_VERSION, PROTOCOL_VERSION

    fields = asdict(old)
    fields.pop("identity_prompt_version")
    fields.pop("auxiliary_protocol")
    fields.pop("nonperson_policy_version")
    assert old.fingerprint() == fingerprint({
        "protocol": PROTOCOL_VERSION, "prompt": PROMPT_VERSION,
        "compiler": COMPILER_VERSION, "task": fields,
    })


def test_unknown_prompt_version_is_rejected():
    with pytest.raises(ValueError):
        check_version("unknown")


def test_schema_titles_are_display_only_and_real_title_fields_survive():
    schema = {"title": "Display", "properties": {"title": {"title": "Title", "type": "string"}},
              "const": {"title": "literal"}, "default": {"title": "default"}, "required": ["title"]}
    assert compact_schema(schema) == {
        "properties": {"title": {"type": "string"}}, "const": {"title": "literal"},
        "default": {"title": "default"}, "required": ["title"],
    }
    assert schema["properties"]["title"]["title"] == "Title"


@pytest.mark.parametrize("roster", [True, False])
def test_prompt_schema_retains_constraints_examples_and_source(roster):
    def message(compact):
        if roster:
            return build_roster_messages(chapter_title="标题", chapter_lines=["「你好」"],
                                         existing_characters=[], sourced=True, compact=compact)
        return build_labeling_messages(context_lines=["「你好」"], target_ids=["Q1"], compact=compact)

    old, new = message(False), message(True)
    original = old[1]["content"]
    if roster:
        schema = json.loads(original.split("\n", 1)[1].split("\n\n", 1)[0])["output_schema"]
    else:
        schema = json.loads(original.split("输出 schema（JSON Schema）：\n", 1)[1].split("\n\n", 1)[0])
    full, short = (json.dumps(s, ensure_ascii=False, separators=(",", ":"))
                   for s in (schema, compact_schema(schema)))
    assert len(short) < len(full)
    assert new[1]["content"] == original.replace(full, short)


def test_catalog_sharing_keeps_same_names_different_sources_and_unmatched_descriptions():
    pov = dict(character_id="a", name="店员", description="书店", source="user")
    other = {**pov, "character_id": "b"}
    friend = dict(character_id="c", name="阿河", description="邻居", source="model")
    conflicting = {**friend, "source": "user", "relations": [{"value": "店主的朋友"}]}
    ambiguous = dict(name="店员", description="书店")
    revised = dict(name="阿河", description="旧资料")
    msg = build_labeling_messages(
        context_lines=[], target_ids=[], confirmed_characters=[pov, friend],
        book_characters=[pov, other, conflicting], pov_character=pov, compact=True,
        known_characters=[ambiguous, revised, dict(name="阿河", description="邻居")],
    )[1]["content"]
    task = json.loads(msg.split("\n", 1)[1].split("\n\n", 1)[0])
    assert task["known_book_characters"] == [other, conflicting]
    assert task["confirmed_chapter_characters"] == [pov, friend]
    assert task["known_chapter_characters"] == [ambiguous, revised]
    assert task["pov_character"] == {"character_id": "a", "name": "店员"}
    assert "character_id" in task["catalog_rule"]


def test_production_messages_share_only_projected_profiles_and_keep_old_transport():
    _, _, window, state = fixture()
    window.fragment_ids = [f.fragment_id for f in window.fragments]
    state.confirmed_characters = list(state.book_characters)
    state.pov_character_id = state.confirmed_characters[0].character_id

    def message(version):
        state.identity_prompt_version = version
        return _messages_for(window=window, state=state, locked_summary=None)[1]["content"]

    old = message("identity-prompt-compact-1")
    new = message(IDENTITY_PROMPT_VERSION)
    assert old.count("新说明") == 4 and new.count("新说明") == 1
    assert "未来姓名" not in new and "未来说明" not in new
    assert message("identity-prompt-compact-1") == old
