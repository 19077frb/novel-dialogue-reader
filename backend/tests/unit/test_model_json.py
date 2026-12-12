"""模型 JSON 的无歧义格式恢复与拒绝边界。"""

import json

import pytest

from ndr.llm.errors import InvalidModelOutput
from ndr.llm.validation import LabelingTargets, load_json_object, parse_and_validate


@pytest.mark.parametrize("wrap", [
    lambda s: " \ufeff" + s,
    lambda s: "```json\n\ufeff" + s + "\n```",
    lambda s: "``` JSON " + s + "```",
    lambda s: "```json5\r\n" + s + "\r\n```",
    lambda s: json.dumps(s),
    lambda s: s[:-1] + ",\n}",
])
def test_complete_object_is_preserved(wrap):
    data = {"原文": '冒号：逗号，\\" ,} ,] \u2028 \u2029 😀', "labels": ["a", "b"]}
    assert load_json_object(wrap(json.dumps(data, ensure_ascii=False))) == data


def test_repair_only_touches_delimiters_and_string_encoding():
    source = '{"x"：["甲，乙,]","甲\r\n乙\t丙",{"x":"a\\\"b\\\\"，} , ]，"n" : 0,}'
    assert load_json_object(source) == {"x": ["甲，乙,]", "甲\r\n乙\t丙", {"x": 'a"b\\'}], "n": 0}
    assert load_json_object('{"x":1,"x":1}') == {"x": 1}


@pytest.mark.parametrize("source", [
    "", "null",
    "说明\n{}", "{}{}", '["{}"]', "```json\n{}\n``` 解释", "```json\n{}", "```py\n{}\n```",
    '{"x":1,"x":true}', '{"x":{"k":"a","k":"b"}}', '{"x":1,', '{"x":[,]}', '{"x":[1,,]}',
    '{"x":1 "y":2}', '{"x":NaN}', '{"x":1e999}', '{"x":"\ud800"}', r'{"x":"\udfff"}',
    json.dumps(json.dumps("{}")), "[" * 2000 + "]" * 2000, '{"x":' + "9" * 5000 + "}",
])
def test_invalid_or_ambiguous_output_has_a_stable_error(source):
    with pytest.raises(InvalidModelOutput):
        load_json_object(source)


def test_repair_does_not_authorize_model_claims():
    text = '{"schema_version":"1.0","visible_from_cp":2,"labels":[],}'
    report = parse_and_validate(text, LabelingTargets(quote_ids=("q1",)))
    assert not report.ok and "visible_from_cp" in report.messages[0]
