"""引号扫描：只提出候选引语。

规则：

- 用栈处理嵌套与跨段；记录 delimiter 与 nesting_depth，父引语通过开引号位置回填。
- **不给说话人、不做轮流分配、不做人名匹配**：本模块只输出位置、层级、配对与弱类型提示。
- 长度保护：单个候选超过 ``max_length_cp`` 个码点，或跨过超过 ``max_span_paragraphs`` 个换行，
  一律丢弃并给出警告；开引号停留过久也会被放弃（防止一个异常引号吞掉整章）。
- 收尾时仍未配对的开引号 / 找不到开引号的闭引号都写入警告，绝不静默忽略。
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field

from ..domain.enums import QuoteKind
from .delimiters import CLOSING_TO_PAIR, OPENING_TO_PAIR, DelimiterPair
from .ids import quote_id_for

SCANNER_VERSION = "quote-scan-1"

AUTO_CLOSE_REPLACEMENT = "”"

DEFAULT_MAX_QUOTE_LENGTH_CP = 1200
DEFAULT_MAX_SPAN_PARAGRAPHS = 3
DEFAULT_MAX_NESTING_DEPTH = 8


@dataclass(frozen=True)
class ScanLimits:
    max_length_cp: int = DEFAULT_MAX_QUOTE_LENGTH_CP
    # 硬上限：开引号超过 4 倍长度上限仍未闭合就放弃（防止异常引号吞掉整章）。
    hard_ceiling_factor: int = 4
    max_span_paragraphs: int = DEFAULT_MAX_SPAN_PARAGRAPHS
    max_nesting_depth: int = DEFAULT_MAX_NESTING_DEPTH


@dataclass(frozen=True)
class ScanWarning:
    code: str
    position_cp: int
    delimiter: str
    detail: str


@dataclass(frozen=True)
class ScannedQuote:
    quote_id: str
    start_cp: int
    end_cp: int
    delimiter: str
    opening: str
    closing: str
    nesting_depth: int
    parent_quote_id: str | None
    kind_hint: QuoteKind | None
    normalized: bool = False

    @property
    def inner_start_cp(self) -> int:
        return self.start_cp + len(self.opening)

    @property
    def inner_end_cp(self) -> int:
        return self.end_cp - len(self.closing)

    @property
    def length_cp(self) -> int:
        return self.end_cp - self.start_cp


@dataclass(frozen=True)
class ScanResult:
    quotes: tuple[ScannedQuote, ...]
    warnings: tuple[ScanWarning, ...]
    stats: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class AutoClosePoint:
    """一个虚拟右引号；码点仍指向原文，不在 canonical 中插入字符。"""

    opening_cp: int
    close_cp: int
    replacement: str = AUTO_CLOSE_REPLACEMENT


@dataclass
class _OpenQuote:
    pair: DelimiterPair
    start_cp: int


@dataclass
class _RawQuote:
    start_cp: int
    end_cp: int
    pair: DelimiterPair
    depth: int
    parent_start_cp: int | None
    normalized: bool = False


def scan_quotes(
    canonical_text: str,
    *,
    book_version_id: str,
    scanner_version: str = SCANNER_VERSION,
    limits: ScanLimits | None = None,
    auto_close_points: Sequence[AutoClosePoint] = (),
    volume_starts: frozenset[int] = frozenset(),
) -> ScanResult:
    """扫描候选引语；返回候选与警告（不涉及任何说话人判断）。"""

    limits = limits or ScanLimits()
    stack: list[_OpenQuote] = []
    raw_quotes: list[_RawQuote] = []
    warnings: list[ScanWarning] = []
    abandoned = 0
    hard_ceiling = limits.max_length_cp * limits.hard_ceiling_factor

    virtual_closes: dict[int, list[AutoClosePoint]] = {}
    for point in auto_close_points:
        if point.close_cp <= point.opening_cp or point.close_cp > len(canonical_text):
            warnings.append(
                ScanWarning(
                    code="invalid_auto_close",
                    position_cp=point.opening_cp,
                    delimiter="curly_double",
                    detail="虚拟闭合点不在开引号之后，已忽略。",
                )
            )
            continue
        if point.replacement not in CLOSING_TO_PAIR:
            warnings.append(
                ScanWarning(
                    code="invalid_auto_close",
                    position_cp=point.opening_cp,
                    delimiter="curly_double",
                    detail="虚拟闭合字符不是已支持的右引号，已忽略。",
                )
            )
            continue
        virtual_closes.setdefault(point.close_cp, []).append(point)
    for points in virtual_closes.values():
        points.sort(key=lambda item: item.opening_cp, reverse=True)

    def close(pair: DelimiterPair, end_cp: int, opening_cp: int | None = None) -> None:
        """实际闭引号匹配最近的同类开口，虚拟闭合还必须命中指定位置。"""
        virtual = opening_cp is not None
        for position in range(len(stack) - 1, -1, -1):
            opened = stack[position]
            if opened.pair is pair and (not virtual or opened.start_cp == opening_cp):
                break
        else:
            if opening_cp is None:
                warnings.append(ScanWarning(
                    code="stray_close", position_cp=end_cp - 1, delimiter=pair.name,
                    detail="闭引号没有对应的开引号，已忽略。",
                ))
            else:
                warnings.append(ScanWarning(
                    code="invalid_auto_close", position_cp=opening_cp, delimiter=pair.name,
                    detail="虚拟闭合点没有匹配到指定开引号，已忽略。",
                ))
            return

        # 未配对的内层开口按原顺序告警，不人为配平。
        for orphan in stack[position + 1:]:
            before = "虚拟闭合" if virtual else "匹配到闭引号"
            warnings.append(ScanWarning(
                code="unclosed_quote", position_cp=orphan.start_cp, delimiter=orphan.pair.name,
                detail=f"该开引号在{before}前被更外层引号关闭，已放弃该候选。",
            ))
        del stack[position:]
        raw_quotes.append(_RawQuote(
            start_cp=opened.start_cp,
            end_cp=end_cp,
            pair=pair,
            depth=len(stack),
            parent_start_cp=stack[-1].start_cp if stack else None,
            normalized=virtual,
        ))

    def finish_volume() -> None:
        for orphan in reversed(stack):
            warnings.append(ScanWarning(
                code="unclosed_quote", position_cp=orphan.start_cp, delimiter=orphan.pair.name,
                detail="文本结束时仍未闭合，已放弃该候选。",
            ))
        stack.clear()

    for index, char in enumerate(canonical_text):
        if volume_starts and index in volume_starts:
            finish_volume()
        for point in virtual_closes.get(index, ()):
            close(CLOSING_TO_PAIR[point.replacement], index, point.opening_cp)

        # 硬上限保护：开口太久仍未闭合的开引号直接放弃，避免吞掉后文。
        while stack and index - stack[-1].start_cp > hard_ceiling:
            dropped = stack.pop(0)
            abandoned += 1
            warnings.append(
                ScanWarning(
                    code="unclosed_quote",
                    position_cp=dropped.start_cp,
                    delimiter=dropped.pair.name,
                    detail=(
                        f"开引号在 {hard_ceiling} 码点（长度上限的 "
                        f"{limits.hard_ceiling_factor} 倍）内没有闭合，已放弃该候选。"
                    ),
                )
            )

        opening_pair = OPENING_TO_PAIR.get(char)
        if opening_pair is not None:
            if len(stack) >= limits.max_nesting_depth:
                warnings.append(
                    ScanWarning(
                        code="nesting_too_deep",
                        position_cp=index,
                        delimiter=opening_pair.name,
                        detail=f"嵌套超过 {limits.max_nesting_depth} 层，按正文处理。",
                    )
                )
                continue
            stack.append(_OpenQuote(pair=opening_pair, start_cp=index))
            continue

        closing_pair = CLOSING_TO_PAIR.get(char)
        if closing_pair is not None:
            close(closing_pair, index + 1)

    finish_volume()

    # 长度与跨段保护：超限的候选不输出（但已经在上面的警告里留痕）。
    kept: list[_RawQuote] = []
    for raw in raw_quotes:
        length = raw.end_cp - raw.start_cp
        if length > limits.max_length_cp:
            warnings.append(
                ScanWarning(
                    code="quote_too_long",
                    position_cp=raw.start_cp,
                    delimiter=raw.pair.name,
                    detail=f"候选长度 {length} 超过上限 {limits.max_length_cp}，已丢弃。",
                )
            )
            continue
        breaks = canonical_text.count("\n", raw.start_cp, raw.end_cp)
        if breaks > limits.max_span_paragraphs:
            warnings.append(
                ScanWarning(
                    code="quote_spans_too_many_paragraphs",
                    position_cp=raw.start_cp,
                    delimiter=raw.pair.name,
                    detail=(
                        f"候选跨了 {breaks} 个换行，超过上限 "
                        f"{limits.max_span_paragraphs}，已丢弃。"
                    ),
                )
            )
            continue
        kept.append(raw)

    id_by_start = {
        raw.start_cp: quote_id_for(
            book_version_id, raw.start_cp, raw.end_cp, scanner_version
        )
        for raw in kept
    }

    quotes = tuple(
        ScannedQuote(
            quote_id=id_by_start[raw.start_cp],
            start_cp=raw.start_cp,
            end_cp=raw.end_cp,
            delimiter=raw.pair.name,
            opening=raw.pair.opening,
            closing=raw.pair.closing,
            nesting_depth=raw.depth,
            parent_quote_id=(
                id_by_start.get(raw.parent_start_cp) if raw.parent_start_cp is not None else None
            ),
            kind_hint=raw.pair.hint_for_depth(raw.depth),
            normalized=raw.normalized,
        )
        for raw in sorted(kept, key=lambda item: item.start_cp)
    )

    counts = Counter(warning.code for warning in warnings)
    stats = {
        "quotes": len(quotes),
        "top_level_quotes": sum(1 for quote in quotes if quote.nesting_depth == 0),
        "warnings": len(warnings),
        "abandoned_open_quotes": abandoned,
        "stray_closes": counts["stray_close"],
        "unclosed_quotes": counts["unclosed_quote"],
        "dropped_too_long": counts["quote_too_long"],
        "dropped_too_many_paragraphs": counts["quote_spans_too_many_paragraphs"],
        "depth_limit_hits": counts["nesting_too_deep"],
        "normalized_closes": sum(raw.normalized for raw in raw_quotes),
    }
    return ScanResult(quotes=quotes, warnings=tuple(warnings), stats=stats)
