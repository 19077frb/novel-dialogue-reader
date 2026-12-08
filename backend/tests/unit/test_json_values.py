"""Stored JSON readers preserve fallback identity, shape policy and errors."""

import pytest

from ndr.json_values import json_object, json_string_list, load_json


@pytest.mark.parametrize("raw", [None, "", "{", " \n"])
def test_missing_or_invalid_json_returns_the_supplied_default(raw):
    default = {"kept": []}
    assert load_json(raw, default) is default
    assert default == {"kept": []}


@pytest.mark.parametrize("raw, expected", [
    ("null", None), ("false", False), ("0", 0), ('""', ""), ("[]", []), ("{}", {}),
])
def test_valid_json_is_not_replaced_by_a_default(raw, expected):
    default = object()
    actual = load_json(raw, default)
    assert actual is not default and type(actual) is type(expected) and actual == expected


def test_object_and_list_readers_keep_distinct_shapes_and_fresh_defaults():
    assert json_object('{"chapter":null}') == {"chapter": None}
    for raw in (None, "broken", "null", "false", "7", '"text"', "[]", "{}"):
        assert json_object(raw) == {} and json_string_list(raw) == []
        assert json_object(raw) is not json_object(raw)
        assert json_string_list(raw) is not json_string_list(raw)
    assert json_string_list('[null,true,3,1.5,{"name":"林舟"},["甲"]]') == [
        "None", "True", "3", "1.5", "{'name': '林舟'}", "['甲']",
    ]


@pytest.mark.parametrize("reader", [lambda raw: load_json(raw, {}), json_object, json_string_list])
@pytest.mark.parametrize("raw, error", [(1, TypeError), (b"\xff", UnicodeDecodeError)])
def test_non_json_decode_errors_propagate(reader, raw, error):
    with pytest.raises(error):
        reader(raw)
