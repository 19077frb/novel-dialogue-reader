"""模型回复必须整体表示一个对象。这里只处理表示方式，业务字段由各任务校验。"""

import json
import math
from typing import Any

from .errors import InvalidModelOutput

# 解码器能处理比深拷贝、归档更深的树。为后两者留出递归余量。
MAX_JSON_DEPTH = 64


def check_json_tree(value: Any, depth: int = 0) -> None:
    """保证回复及其元数据都可安全复制、写入 UTF-8 和归档。"""

    if isinstance(value, (dict, list)):
        if depth >= MAX_JSON_DEPTH:
            raise ValueError("JSON 嵌套过深")
        if isinstance(value, dict):
            for key in value:
                key.encode("utf-8")
            value = value.values()
        for item in value:
            check_json_tree(item, depth + 1)
    elif isinstance(value, str):
        value.encode("utf-8")
    elif isinstance(value, float) and not math.isfinite(value):
        raise ValueError("JSON 数字超限")


def _unwrap(text: str, *, recover: bool) -> str:
    text = text.strip()
    if recover:
        text = text.removeprefix("\ufeff").strip()
    if not text.startswith("```"):
        return text
    fence = text[:len(text) - len(text.lstrip("`"))]
    if not text.endswith(fence):
        raise InvalidModelOutput("代码块没有正确闭合，拒绝解析。")
    body = text[len(fence):-len(fence)].strip(" \t")
    for tag in ("json5", "json"):
        if body[:len(tag)].lower() == tag:
            body = body[len(tag):].lstrip(" \t")
            break
    if not recover and not (body.startswith(("\r", "\n")) and body.endswith(("\r", "\n"))):
        raise InvalidModelOutput("被截断的代码块没有完整的起止行。")
    body = body.strip()
    return body.removeprefix("\ufeff").strip() if recover else body


def _repair_punctuation(text: str) -> str:
    """仅在严格解析失败后扫描一次。字符串内保留标点、引号转义及原有换行。"""

    chars = list(text)
    quoted = escaped = False
    comma = None
    previous = ""
    for index, char in enumerate(text):
        if quoted:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
            elif char in "\r\n\t":
                chars[index] = json.dumps(char)[1:-1]
            continue
        if char in " \r\n\t":
            continue
        if char == '"':
            quoted = True
        elif char in "，：":
            chars[index] = char = "," if char == "，" else ":"
        elif char in "]}" and comma is not None:
            chars[comma] = ""
        # 拒绝把 [,] 或 [1,,] 中的空项当成可去除的尾逗号。
        comma = index if char == "," and previous not in "{[,:" else None
        previous = char
    return "".join(chars)


def unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        # True == 1，直接比较 Python 值会误把类型冲突当成相同。
        if key in result and json.dumps(result[key], sort_keys=True) != json.dumps(
            value, sort_keys=True
        ):
            raise InvalidModelOutput("模型输出存在同名字段且内容冲突。")
        result[key] = value
    return result


def _decode(text: str, *, recover: bool) -> Any:
    text = _unwrap(text, recover=recover)
    if not text:
        raise InvalidModelOutput("模型返回空内容。")
    try:
        return json.loads(text, object_pairs_hook=unique_fields)
    except json.JSONDecodeError:
        if not recover:
            raise
        repaired = _repair_punctuation(text)
        if repaired == text:
            raise
        return json.loads(repaired, object_pairs_hook=unique_fields)


def load_json_object(payload: str, *, recover: bool = True) -> dict[str, Any]:
    """完整解码，最多展开一层额外字符串编码。不拼接残缺输出或截取片段。"""

    try:
        data = _decode(payload, recover=recover)
        if recover and isinstance(data, str):
            data = _decode(data, recover=True)
        if not isinstance(data, dict):
            raise InvalidModelOutput("模型输出的顶层必须是 JSON 对象。")
        check_json_tree(data)
    except json.JSONDecodeError as exc:
        raise InvalidModelOutput(
            "模型输出不是合法 JSON（不接受从长文本中截取片段）。",
            details={"reason": f"{exc.msg} at line {exc.lineno} column {exc.colno}"},
        ) from exc
    except (ValueError, RecursionError) as exc:
        raise InvalidModelOutput("模型输出含无效字符、超限数字或过深嵌套。") from exc
    return data
