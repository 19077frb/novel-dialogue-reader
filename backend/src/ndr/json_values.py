"""Read stored JSON with the caller's existing fallback policy."""

import json
from typing import Any


def load_json(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


def json_object(raw: str | None) -> dict[str, Any]:
    value = load_json(raw, {})
    return value if isinstance(value, dict) else {}


def json_string_list(raw: str | None) -> list[str]:
    value = load_json(raw, [])
    return [str(item) for item in value] if isinstance(value, list) else []
