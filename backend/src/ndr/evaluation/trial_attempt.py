"""Single model call and accounting shared by the bounded, opt-in trials."""

import time
from collections.abc import Callable

from pydantic import ValidationError

from ..llm.adapter import ProviderAdapter
from ..llm.errors import InvalidModelOutput, ProviderError, ProviderErrorKind


def unknown_usage(record: dict) -> bool:
    usage = record["usage"]
    return usage.get("total_tokens") is None or usage.get("unknown", False)


async def run_attempt(
    adapter: ProviderAdapter,
    messages: list[dict[str, str]],
    max_tokens: int,
    accept: Callable[[dict], None],
    *,
    validation_error: type[ValueError] = ValidationError,
) -> tuple[dict, bool]:
    """Record exactly one attempt. Only a fully accounted format error can retry."""
    started = time.perf_counter()
    raw = None
    usage = {"unknown": True, "total_tokens": None}
    try:
        raw = dict(await adapter.generate_labels({
            "messages": messages, "max_tokens": max_tokens, "max_tokens_override": max_tokens,
        }))
        usage = raw.pop("_usage", usage)
        accept(raw)
        record = {"ok": True, "raw": raw, "usage": usage}
        retry = False
    except (InvalidModelOutput, validation_error) as exc:
        record = {"ok": False, "raw": raw, "usage": usage, "error": str(exc)}
        retry = True
    except ProviderError as exc:
        record = {
            "ok": False,
            "raw": raw,
            "usage": exc.details.get("usage", usage),
            "error": exc.kind.value,
            "details": exc.details,
        }
        retry = exc.kind is ProviderErrorKind.INVALID_OUTPUT
    record["elapsed_seconds"] = time.perf_counter() - started
    return record, retry and not unknown_usage(record)


def trial_totals(attempts: list[dict], started: float) -> dict:
    return {
        "wall_seconds": time.perf_counter() - started,
        "known_tokens": sum(r["usage"].get("total_tokens") or 0 for r in attempts),
        "unknown_usage_calls": sum(unknown_usage(r) for r in attempts),
        "first_pass_ok": attempts[0]["ok"],
    }
