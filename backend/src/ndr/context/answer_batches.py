"""Bound the answer separately from the reader's selected source window."""

from dataclasses import replace

from .budget import BudgetItemKind as Kind
from .budget import estimate_tokens
from .full_source import FullContextError
from .source_selection import ContextFragment
from .window_builder import ProcessingWindow, WindowPlan, _hash

BATCH_VERSION = "full-source-answers-1"
MAX_ANSWER_TARGETS = 64


def _evidence(fragments):
    """Keep original text outside this batch, without extra labels or scene decisions."""
    if not fragments:
        return ()
    start, end = fragments[0].start_cp, fragments[-1].end_cp
    return (ContextFragment(
        f"source:{start}:{end}", Kind.OVERLAP, start, end,
        "".join(fragment.text for fragment in fragments), "other_answer_context",
    ),)


def answer_batches(window: ProcessingWindow, limit: int) -> tuple[ProcessingWindow, ...]:
    """Use balanced contiguous target sets and the exact same visible source."""
    count = len(window.target_quote_ids)
    if count <= limit:
        return (window,)
    parts = (count + limit - 1) // limit
    source = tuple(f for f in window.fragments if f.reason != "complete_boundary_source")
    boundary = window.fragments[len(source):]
    indexes = [i for i, f in enumerate(source) if f.kind is Kind.TARGET_QUOTE]
    if tuple(source[i].fragment_id for i in indexes) != window.target_quote_ids:
        raise FullContextError("原文与待回答的对白不一致，未调用模型")
    selection = window.window_id.partition(".")[0]
    batches = []
    for part in range(parts):
        first, after = part * count // parts, (part + 1) * count // parts
        targets = window.target_quote_ids[first:after]
        # Attach preceding narration to its own next target, exactly once.
        start = indexes[first - 1] + 1 if first else 0
        end = indexes[after - 1] + 1 if after < count else len(source)
        fragments = (
            _evidence(source[:start]) + source[start:end] + _evidence(source[end:]) + boundary
        )
        digest = _hash(BATCH_VERSION, window.dependency_hash, targets)
        batches.append(replace(
            window, window_id=f"{selection}.{digest[:16]}", dependency_hash=digest,
            target_quote_ids=targets, fragments=fragments,
            estimated_tokens={
                **window.estimated_tokens,
                "target_tokens": sum(estimate_tokens(f.text) for f in fragments
                                     if f.kind is Kind.TARGET_QUOTE),
                "overlap_tokens": sum(estimate_tokens(f.text) for f in fragments
                                      if f.kind is Kind.OVERLAP),
            },
            carry_from_window_id=batches[-1].window_id if batches else window.carry_from_window_id,
            carry_last_quote_id=(batches[-1].target_quote_ids[-1] if batches
                                 else window.carry_last_quote_id),
        ))
    return tuple(batches)


def dispatch_plan(plan: WindowPlan, version: str | None, splits: dict[str, str]) -> WindowPlan:
    """Expand only selected windows. Old jobs keep their frozen plan until an explicit retry."""
    if not version and not splits:
        return plan
    if version not in (None, BATCH_VERSION) or not plan.policy.full_source:
        raise FullContextError("无法恢复原任务的分批规则，未调用模型")
    seen = set()

    def expand(window):
        if window.window_id not in splits:
            yield window
            return
        count = len(window.target_quote_ids)
        if count < 2 or splits[window.window_id] != window.dependency_hash:
            raise FullContextError("待重试的对白或原文已变化，未调用模型")
        seen.add(window.window_id)
        for batch in answer_batches(window, min(MAX_ANSWER_TARGETS, (count + 1) // 2)):
            yield from expand(batch)

    windows = tuple(
        child for window in plan.windows
        for batch in (answer_batches(window, MAX_ANSWER_TARGETS) if version else (window,))
        for child in expand(batch)
    )
    if seen != splits.keys():
        raise FullContextError("未找到原任务中被截断的对白，未调用模型")
    return replace(plan, windows=windows)
