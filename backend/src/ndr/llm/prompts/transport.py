"""Lossless formatting of generated model contracts, never application data."""

import json


def compact_schema(schema):
    """Drop display titles only at schema nodes, preserving fields and literal JSON."""
    if not isinstance(schema, dict):
        return schema
    result = dict(schema)
    result.pop("title", None)
    for key in ("properties", "$defs"):
        if key in schema:
            result[key] = {name: compact_schema(node) for name, node in schema[key].items()}
    for key in ("allOf", "anyOf", "oneOf"):
        if key in schema:
            result[key] = [compact_schema(node) for node in schema[key]]
    for key in ("items", "additionalProperties", "not", "if", "then", "else"):
        if key in schema:
            result[key] = compact_schema(schema[key])
    return result


def expression_json(task, data, *, schema=False, **options):
    """Format model messages only. Keep archived values and old task bytes unchanged."""
    from ...characters.prompt_catalog import IDENTITY_PROMPT_VERSION

    if getattr(task, "identity_prompt_version", None) == IDENTITY_PROMPT_VERSION:
        if schema:
            data = compact_schema(data)
        options["separators"] = (",", ":")
    return json.dumps(data, ensure_ascii=False, **options)
