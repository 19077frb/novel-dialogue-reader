"""EPUB → 统一文档树。

流程：安全的 ZIP 读取 → ``META-INF/container.xml`` → OPF（metadata/manifest/spine）→
按 **spine 顺序**读取正文文档 → 目录（nav.xhtml 或 NCX）与 spine 关联 → XHTML 转受限节点树 →
登记资源 → 提取正文与 source_map。

安全边界：

- 归一化路径不得越出包内；拒绝绝对路径、``..``、反斜杠逃逸、重复条目与符号链接条目。
- 容量与数量默认不限；配置正数上限时，超限返回可解释错误。
- 不执行原书脚本：``script``/``style`` 内容既不进正文也不登记为资源；外链图片只告警、不下载。
- 只读取包内已登记资源，资源端点不接受任意磁盘路径。
"""

from __future__ import annotations

import hashlib
import io
import json
import mimetypes
import posixpath
import re
import zipfile
import zlib
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from html.entities import html5
from typing import Any
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

from ..domain.enums import ContentNodeType
from .document import (
    ParsedBook,
    ParsedChapter,
    ParsedMapping,
    ParsedNode,
    ParsedResource,
    collapse_whitespace,
)
from .layout import LayoutNormalizer

EPUB_PARSER_VERSION = "epub-8"
EPUB_NORMALIZATION_VERSION = "canonical-epub-blocks-2"

CONTAINER_PATH = "META-INF/container.xml"
BLOCKED_MEDIA_PREFIXES = ("text/javascript", "application/javascript", "application/ecmascript")
DOCUMENT_MEDIA_TYPES = {"application/xhtml+xml", "text/html", "application/x-dtbncx+xml"}
SKIP_TAGS = {
    "script",
    "style",
    "head",
    "title",
    "meta",
    "link",
    "base",
    "object",
    "embed",
    "iframe",
    "audio",
    "video",
    "template",
    "map",
}
BLOCK_TAGS = {
    "p": ContentNodeType.PARAGRAPH,
    "div": ContentNodeType.PARAGRAPH,
    "section": ContentNodeType.PARAGRAPH,
    "article": ContentNodeType.PARAGRAPH,
    "aside": ContentNodeType.PARAGRAPH,
    "blockquote": ContentNodeType.PARAGRAPH,
    "pre": ContentNodeType.PARAGRAPH,
    "figure": ContentNodeType.PARAGRAPH,
    "figcaption": ContentNodeType.PARAGRAPH,
    "li": ContentNodeType.PARAGRAPH,
    "dd": ContentNodeType.PARAGRAPH,
    "dt": ContentNodeType.PARAGRAPH,
    "td": ContentNodeType.PARAGRAPH,
    "th": ContentNodeType.PARAGRAPH,
    "caption": ContentNodeType.PARAGRAPH,
    "hr": ContentNodeType.SEPARATOR,
    "h1": ContentNodeType.HEADING,
    "h2": ContentNodeType.HEADING,
    "h3": ContentNodeType.HEADING,
    "h4": ContentNodeType.HEADING,
    "h5": ContentNodeType.HEADING,
    "h6": ContentNodeType.HEADING,
}
HEADING_LEVELS = {"h1": 1, "h2": 2, "h3": 3, "h4": 4, "h5": 5, "h6": 6}


class EpubError(Exception):
    """EPUB 结构或安全校验失败；由 API 转成 415/422。"""

    def __init__(self, message: str, *, code: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details or {}


@dataclass(frozen=True)
class EpubLimits:
    max_entries: int = 0
    max_total_uncompressed_bytes: int = 0
    max_entry_uncompressed_bytes: int = 0
    max_spine_items: int = 0

    def __post_init__(self) -> None:
        for name in (
            "max_entries",
            "max_total_uncompressed_bytes",
            "max_entry_uncompressed_bytes",
            "max_spine_items",
        ):
            if getattr(self, name) < 0:
                raise ValueError(f"{name} must be non-negative; 0 means unlimited")


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def normalize_entry_name(name: str) -> str:
    """归一化 ZIP 条目路径；越界或非法时抛 :class:`EpubError`。"""

    if name.startswith("/") or "\\" in name:
        raise EpubError(
            "EPUB 内含非法条目路径（绝对路径或反斜杠）",
            code="EPUB_UNSAFE_PATH",
            details={"entry": name},
        )
    normalized = posixpath.normpath(name)
    if normalized.startswith("../") or normalized == ".." or normalized.startswith("/"):
        raise EpubError(
            "EPUB 条目路径越出包内目录",
            code="EPUB_UNSAFE_PATH",
            details={"entry": name},
        )
    return normalized


def _resolve_href(base_dir: str, href: str) -> tuple[str, str | None]:
    """把 OPF/XHTML 里的相对链接解析成包内路径；返回 ``(path, fragment)``。"""

    parts = urlsplit(href)
    path = unquote(parts.path)
    if parts.scheme or parts.netloc:
        raise EpubError(
            "EPUB 内含外部链接，已拒绝加载",
            code="EPUB_EXTERNAL_REFERENCE",
            details={"href": href},
        )
    joined = (
        posixpath.normpath(posixpath.join(base_dir, path))
        if base_dir
        else posixpath.normpath(path)
    )
    if joined.startswith("../") or joined.startswith("/"):
        raise EpubError(
            "EPUB 链接越出包内目录",
            code="EPUB_UNSAFE_PATH",
            details={"href": href},
        )
    return joined, (parts.fragment or None)


class _Archive:
    """只读、安全校验过的 EPUB ZIP 视图。"""

    def __init__(self, raw: bytes, limits: EpubLimits) -> None:
        try:
            self._zip = zipfile.ZipFile(io.BytesIO(raw))
        except zipfile.BadZipFile as exc:
            raise EpubError(
                "文件不是合法的 EPUB/ZIP 容器",
                code="EPUB_NOT_A_ZIP",
                details={"reason": str(exc)},
            ) from exc

        self.limits = limits
        self._entries: dict[str, zipfile.ZipInfo] = {}
        total = 0
        for info in self._zip.infolist():
            if info.is_dir():
                continue
            name = normalize_entry_name(info.filename)
            if info.flag_bits & 0x1:
                raise EpubError(
                    "EPUB 含加密条目，暂不支持",
                    code="EPUB_ENCRYPTED_ENTRY",
                    details={"entry": name},
                )
            mode = (info.external_attr >> 16) & 0o170000
            if mode == 0o120000:
                raise EpubError(
                    "EPUB 含符号链接条目，已拒绝",
                    code="EPUB_SYMLINK_ENTRY",
                    details={"entry": name},
                )
            if name in self._entries:
                raise EpubError(
                    "EPUB 含重复条目路径",
                    code="EPUB_DUPLICATE_ENTRY",
                    details={"entry": name},
                )
            if (
                limits.max_entry_uncompressed_bytes > 0
                and info.file_size > limits.max_entry_uncompressed_bytes
            ):
                raise EpubError(
                    "EPUB 单条目解压后过大",
                    code="EPUB_ENTRY_TOO_LARGE",
                    details={
                        "entry": name,
                        "size_bytes": info.file_size,
                        "max_entry_bytes": limits.max_entry_uncompressed_bytes,
                    },
                )
            total += info.file_size
            if (
                limits.max_total_uncompressed_bytes > 0
                and total > limits.max_total_uncompressed_bytes
            ):
                raise EpubError(
                    "EPUB 解压总量超过上限",
                    code="EPUB_SIZE_LIMIT",
                    details={
                        "total_uncompressed_bytes": total,
                        "max_total_bytes": limits.max_total_uncompressed_bytes,
                    },
                )
            if limits.max_entries > 0 and len(self._entries) >= limits.max_entries:
                raise EpubError(
                    "EPUB 条目数量超过上限",
                    code="EPUB_ENTRY_LIMIT",
                    details={"max_entries": limits.max_entries},
                )
            self._entries[name] = info

    def exists(self, name: str) -> bool:
        return name in self._entries

    def read(self, name: str) -> bytes:
        if name not in self._entries:
            raise EpubError(
                "EPUB 内缺少条目",
                code="EPUB_MISSING_ENTRY",
                details={"entry": name},
            )
        with self._zip.open(name) as handle:
            return handle.read()

    def names(self) -> Iterable[str]:
        return tuple(self._entries)


@dataclass
class _ManifestItem:
    item_id: str
    href: str
    media_type: str
    properties: tuple[str, ...]
    path: str
    # href 指向包外（http/https 等）：目录项允许存在，但正文/资源都不会去下载。
    external: bool = False


@dataclass
class _RawBlock:
    """文档内按顺序排布的块；图片块没有文本。"""

    node_type: ContentNodeType
    text: str = ""
    level: int | None = None
    resource_id: str | None = None
    media_type: str | None = None
    # "ok" / "missing"（包内缺失或未登记）/ "external"（外链，已单独告警）
    image_status: str | None = None
    image_alt: str | None = None
    missing_src: str | None = None
    ruby: list[dict[str, Any]] = field(default_factory=list)
    source_href: str | None = None
    source_start_cp: int | None = None
    continuation: bool = False
    toc_targets: list[tuple[str, int]] = field(default_factory=list)

    @property
    def is_image(self) -> bool:
        return self.node_type is ContentNodeType.IMAGE


@dataclass
class _Document:
    path: str
    blocks: list[_RawBlock] = field(default_factory=list)
    headings: list[str] = field(default_factory=list)
    repaired_entities: bool = False
    normalized_layout_groups: int = 0
    anchors: dict[str, tuple[int, int]] = field(default_factory=dict)
    chapter_title: str | None = None


def _group_illustration_pages(
    documents: list[tuple[str, _Document]], toc_titles: dict[str, str],
) -> list[tuple[str, _Document]]:
    """Group image-only spine pages without moving blocks or losing source paths.

    A TOC-linked image page introduces the next text chapter (often a title plate).
    Unlisted illustrations follow the preceding chapter; leading pages and pages
    from a new package directory precede the next chapter. Image-only books remain
    readable as one chapter.
    """
    groups: list[list[tuple[str, _Document]]] = []
    pending: list[tuple[str, _Document]] = []
    for path, doc in documents:
        image_only = any(block.is_image for block in doc.blocks) and not any(
            block.text for block in doc.blocks
        )
        if image_only:
            same_directory = bool(groups) and (
                posixpath.dirname(groups[-1][-1][0]) == posixpath.dirname(path)
            )
            if groups and not pending and path not in toc_titles and same_directory:
                groups[-1].append((path, doc))
            else:
                pending.append((path, doc))
            continue
        groups.append([*pending, (path, doc)])
        pending = []
    if pending:
        if groups:
            groups[-1].extend(pending)
        else:
            groups.append(pending)

    result: list[tuple[str, _Document]] = []
    for group in groups:
        # Prefer a text document as the chapter's source/title. The leading title
        # plate provides a fallback only when the text document has no TOC title.
        primary = next((pair for pair in group if any(b.text for b in pair[1].blocks)), group[0])
        path, doc = primary
        merged = _Document(path=path, headings=list(doc.headings))
        merged.chapter_title = doc.chapter_title
        for source_path, source_doc in group:
            for block in source_doc.blocks:
                if block.source_href is None:
                    block.source_href = source_path
                merged.blocks.append(block)
        if path not in toc_titles:
            fallback = next((toc_titles[p] for p, _ in group if p in toc_titles), None)
            if fallback:
                merged.headings.insert(0, fallback)
        if merged.chapter_title is None:
            merged.chapter_title = next(
                (d.chapter_title for _, d in group if d.chapter_title), None,
            )
        result.append((path, merged))
    return result


def _group_by_toc(
    documents: list[tuple[str, _Document]], entries: list[dict[str, str]], warnings: list[str],
) -> list[tuple[str, _Document]] | None:
    """Use TOC boundaries in spine order, including in-document anchors.

    Preserve every block exactly once. Volume/leaf links sharing a boundary are
    deduplicated; unlisted resources continue the current chapter, not a new one.
    """
    flat: list[_RawBlock] = []
    starts: dict[str, int] = {}
    docs = dict(documents)
    text_seen = False
    for path, doc in documents:
        starts[path] = len(flat)
        source_cursor = 0
        for block in doc.blocks:
            block.source_href = path
            if block.text:
                if text_seen:
                    source_cursor += 1
                block.source_start_cp = source_cursor
                source_cursor += len(block.text)
                text_seen = True
            flat.append(block)
    boundaries: dict[tuple[int, int], dict[str, str]] = {}
    ordered_points = []
    for entry in entries:
        if not entry["href"]:
            continue
        path = entry["href"]
        doc = docs.get(path)
        if doc is None:
            warnings.append(f"目录项未指向可读正文，已忽略该边界：{path}")
            continue
        fragment = entry.get("fragment", "")
        if fragment:
            if fragment not in doc.anchors:
                warnings.append(f"目录锚点不存在，已忽略该边界：{path}#{fragment}")
                continue
            index, offset = doc.anchors[fragment]
        else:
            index, offset = 0, 0
        index += starts[path]
        if index < len(flat) and flat[index].text and offset == len(flat[index].text):
            index, offset = index + 1, 0
        if index >= len(flat):
            continue
        point = (index, offset)
        ordered_points.append(point)
        previous = boundaries.get(point)
        if previous is None or previous.get("parent") == "true":
            boundaries[point] = entry
    if not boundaries:
        return None
    if ordered_points != sorted(ordered_points):
        warnings.append("原目录顺序与正文不一致，已按正文顺序整理章节。")
    points = sorted(boundaries)
    if points[0] != (0, 0):
        first_index, first_offset = points[0]
        if not first_offset and not any(block.text for block in flat[:first_index]):
            boundaries[(0, 0)] = boundaries.pop(points[0])
            points[0] = (0, 0)
        else:
            boundaries[(0, 0)] = {"href": documents[0][0], "title": "卷首"}
            points.insert(0, (0, 0))
    result = []
    for number, start in enumerate(points):
        end = points[number + 1] if number + 1 < len(points) else (len(flat), 0)
        entry = boundaries[start]
        chapter_title = entry.get("title") or "正文"
        if volume := entry.get("volume"):
            chapter_title = f"{volume} · {chapter_title}"
        document = _Document(path=entry["href"], chapter_title=chapter_title)
        for index in range(start[0], min(len(flat), end[0] + bool(end[1]))):
            block = flat[index]
            left = start[1] if index == start[0] else 0
            right = end[1] if index == end[0] else len(block.text)
            if block.text and (left or right < len(block.text)):
                if right <= left:
                    continue
                ruby = [{**r, "start": r["start"] - left, "end": r["end"] - left}
                        for r in block.ruby if left <= r["start"] and r["end"] <= right]
                block = replace(
                    block, text=block.text[left:right], ruby=ruby,
                    continuation=left > 0,
                    source_start_cp=(block.source_start_cp or 0) + left,
                    toc_targets=[(node_id, offset - left)
                                 for node_id, offset in block.toc_targets
                                 if left <= offset < right
                                 or (offset == right == len(block.text))],
                )
            document.blocks.append(block)
        if document.blocks:
            result.append((entry["href"], document))
    warnings.append("EPUB 章节按原目录及锚点划分，未列入目录的正文文件并入所属章节。")
    return result


def _normalize_html_entities(data: bytes) -> bytes:
    """Only normalize standard, semicolon-terminated entities; never recover HTML tags.

    ASCII numeric references preserve the document's declared encoding. Leave literal
    CDATA/comments/processing instructions and custom DTD entity definitions untouched.
    """
    if re.search(rb"<!ENTITY\s", data, re.IGNORECASE):
        return data

    def replace(match: re.Match[bytes]) -> bytes:
        name = match.group(1)
        if name is None or name in {b"amp", b"lt", b"gt", b"quot", b"apos"}:
            return match.group(0)
        value = html5.get(name.decode("ascii") + ";")
        if value is None:
            return match.group(0)
        return "".join(f"&#{ord(char)};" for char in value).encode("ascii")

    return re.sub(
        rb"<!--.*?-->|<!\[CDATA\[.*?\]\]>|<\?.*?\?>|&([A-Za-z][A-Za-z0-9]*);",
        replace, data, flags=re.DOTALL,
    )


class _BlockBuilder:
    """把 XHTML 元素流转换成受限块列表。"""

    def __init__(self, resolve_image) -> None:  # noqa: ANN001 - 回调注入以便测试
        self.blocks: list[_RawBlock] = []
        self._current: _RawBlock | None = None
        self._resolve_image = resolve_image
        self._anchors: dict[str, tuple[_RawBlock | None, int, int]] = {}

    def mark_anchor(self, anchor: str, offset: int | None = None) -> None:
        if anchor not in self._anchors:
            self._anchors[anchor] = (
                self._current, len(self.blocks),
                offset if offset is not None else len(self._current.text) if self._current else 0,
            )

    def anchors(self) -> dict[str, tuple[int, int]]:
        indexes = {id(block): index for index, block in enumerate(self.blocks)}
        return {name: (indexes.get(id(block), fallback), offset if id(block) in indexes else 0)
                for name, (block, fallback, offset) in self._anchors.items()}

    def _flush(self) -> None:
        if self._current is None:
            return
        block = self._current
        block.text = block.text.rstrip()
        self._current = None
        if block.text or block.is_image:
            self.blocks.append(block)

    def start_block(self, node_type: ContentNodeType, level: int | None = None) -> None:
        self._flush()
        self._current = _RawBlock(node_type=node_type, level=level)

    def add_text(self, text: str) -> tuple[int, int]:
        """追加文本，返回 ``(块内起始偏移, 实际追加长度)``。"""

        if not text:
            return (0, 0)
        if self._current is None:
            self._current = _RawBlock(node_type=ContentNodeType.PARAGRAPH)
        piece = " ".join(text.split()) if text.strip() else ""
        if not piece:
            return (0, 0)
        if not self._current.text:
            piece = piece.lstrip()
        offset = len(self._current.text)
        self._current.text += piece
        return (offset, len(piece))

    def add_image(self, src: str | None, alt: str | None) -> None:
        self._flush()
        block = _RawBlock(node_type=ContentNodeType.IMAGE)
        if not src:
            block.image_status = "missing"
            block.missing_src = alt or ""
        else:
            status, resource_id, media_type = self._resolve_image(src)
            block.image_status = status
            block.resource_id = resource_id
            block.media_type = media_type
            block.image_alt = alt
            if status != "ok":
                block.missing_src = src
        self.blocks.append(block)

    def add_ruby(self, start: int, end: int, base: str, rt: str) -> None:
        if self._current is None:
            self._current = _RawBlock(node_type=ContentNodeType.PARAGRAPH)
        self._current.ruby.append({"start": start, "end": end, "base": base, "rt": rt})

    def finish(self) -> list[_RawBlock]:
        self._flush()
        return self.blocks


def _iter_text(element: ET.Element) -> str:
    parts = [element.text or ""]
    for child in list(element):
        parts.append(_iter_text(child))
        parts.append(child.tail or "")
    return "".join(parts)


def _ndr_paragraph_anchors(element: ET.Element) -> tuple[str, list[tuple[str, int]]]:
    """Collect anchors without splitting the whole-paragraph whitespace normalization."""
    parts: list[str] = []
    targets: list[tuple[str, int]] = []
    cursor = 0

    def visit(node: ET.Element) -> None:
        nonlocal cursor
        if node.get("data-ndr-auxiliary") == "true":
            return
        if anchor := node.get("id") or node.get("{http://www.w3.org/XML/1998/namespace}id"):
            targets.append((anchor, cursor))
        parts.append(node.text or "")
        cursor += len(node.text or "")
        for child in node:
            visit(child)
            parts.append(child.tail or "")
            cursor += len(child.tail or "")

    visit(element)
    raw = "".join(parts)
    normalized = []
    for anchor, position in targets:
        prefix = raw[:position]
        offset = len(" ".join(prefix.split()))
        if prefix and prefix[-1].isspace() and prefix.strip() and raw[position:].strip():
            offset += 1
        normalized.append((anchor, offset))
    return raw, normalized


def _walk(
    element: ET.Element,
    builder: _BlockBuilder,
    *,
    strip_ndr_auxiliary: bool = False,
) -> None:
    tag = _local(element.tag)
    if tag in SKIP_TAGS:
        return
    if strip_ndr_auxiliary and element.get("data-ndr-auxiliary") == "true":
        return

    if (
        strip_ndr_auxiliary and tag == "p"
        and element.get("class") == "node-paragraph"
        and all(_local(child.tag) == "span" for child in element.iter() if child is not element)
    ):
        # NDR splits a paragraph into colored spans. Normalize the original
        # paragraph once, not each fragment (which would erase boundary spaces).
        builder.start_block(ContentNodeType.PARAGRAPH)
        raw, targets = _ndr_paragraph_anchors(element)
        builder.add_text(raw)
        for anchor, offset in targets:
            builder.mark_anchor(anchor, offset)
        return

    block_type = BLOCK_TAGS.get(tag)
    if block_type is not None:
        if block_type is ContentNodeType.SEPARATOR:
            # 分隔符是零长度节点，不往正文里插入原文没有的字符。
            builder.start_block(ContentNodeType.SEPARATOR)
            return
        builder.start_block(block_type, HEADING_LEVELS.get(tag))

    if tag == "br":
        builder.add_text(" ")
        return
    if tag in ("img", "image"):
        builder._flush()
        if anchor := element.get("id") or element.get("{http://www.w3.org/XML/1998/namespace}id"):
            builder.mark_anchor(anchor)
        src = element.get("src") or element.get("{http://www.w3.org/1999/xlink}href")
        builder.add_image(src, element.get("alt"))
        return
    if anchor := (element.get("id") or element.get("{http://www.w3.org/XML/1998/namespace}id")
                  or (element.get("name") if tag == "a" else None)):
        builder.mark_anchor(anchor)
    if tag == "ruby":
        _walk_ruby(element, builder)
        return

    if element.text:
        builder.add_text(element.text)
    for child in list(element):
        _walk(child, builder, strip_ndr_auxiliary=strip_ndr_auxiliary)
        if child.tail:
            builder.add_text(child.tail)


def _walk_ruby(element: ET.Element, builder: _BlockBuilder) -> None:
    base_parts: list[str] = [element.text or ""]
    rt_parts: list[str] = []
    for child in list(element):
        tag = _local(child.tag)
        if tag == "rt":
            rt_parts.append(_iter_text(child))
        elif tag == "rp":
            pass  # 括号回退标记不进正文
        else:
            base_parts.append(_iter_text(child))
        if child.tail:
            base_parts.append(child.tail)

    base = "".join(base_parts)
    rt = " ".join(part.strip() for part in rt_parts if part.strip())
    start, length = builder.add_text(base)
    if length and rt:
        base_text = collapse_whitespace(base)
        builder.add_ruby(start, start + length, base_text, rt)


def _parse_xhtml(  # noqa: ANN001
    data: bytes,
    path: str,
    resolve_image,
    *,
    strip_ndr_auxiliary: bool = False,
    layout_normalizer: LayoutNormalizer | None = None,
    load_css=None,
) -> _Document:
    document = _Document(path=path)
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        normalized = _normalize_html_entities(data)
        try:
            root = ET.fromstring(normalized)
        except ET.ParseError as exc:
            raise EpubError(
                "EPUB 正文文档不是合法 XML/XHTML，标准字符实体兼容后仍无法解析",
                code="EPUB_INVALID_XHTML",
                details={"href": path, "reason": str(exc)},
            ) from exc
        document.repaired_entities = normalized != data

    if layout_normalizer is not None and not strip_ndr_auxiliary:
        document.normalized_layout_groups = layout_normalizer.normalize(root, load_css)

    builder = _BlockBuilder(resolve_image)
    _walk(root, builder, strip_ndr_auxiliary=strip_ndr_auxiliary)
    document.blocks = builder.finish()
    document.anchors = builder.anchors()
    for block in document.blocks:
        if block.node_type is ContentNodeType.HEADING and block.text:
            document.headings.append(block.text)
    return document


def _parse_container(section: bytes) -> str:
    try:
        root = ET.fromstring(section)
    except ET.ParseError as exc:
        raise EpubError(
            "META-INF/container.xml 解析失败",
            code="EPUB_INVALID_CONTAINER",
            details={"reason": str(exc)},
        ) from exc
    for element in root.iter():
        if _local(element.tag) == "rootfile":
            container_ns = "{urn:oasis:names:tc:opendocument:xmlns:container}"
            full_path = element.get("full-path") or element.get(f"{container_ns}full-path")
            if full_path:
                return normalize_entry_name(full_path)
    raise EpubError(
        "container.xml 未声明 rootfile",
        code="EPUB_INVALID_CONTAINER",
        details={},
    )


def _parse_opf(data: bytes) -> tuple[dict[str, str], list[_ManifestItem], list[dict[str, Any]]]:  # noqa: E501
    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        raise EpubError(
            "OPF 解析失败",
            code="EPUB_INVALID_OPF",
            details={"reason": str(exc)},
        ) from exc

    metadata: dict[str, str] = {}
    manifest: list[_ManifestItem] = []
    spine: list[dict[str, Any]] = []
    # base_dir 在调用方补齐：这里先按包内绝对路径记录 href。
    for element in root.iter():
        tag = _local(element.tag)
        if tag in ("title", "language", "creator", "publisher", "identifier"):
            text = (element.text or "").strip()
            if text and tag not in metadata:
                metadata[tag] = text
        elif tag == "meta" and element.get("name", "").lower() == "cover":
            metadata.setdefault("cover_id", (element.get("content") or "").strip())
        elif tag == "reference" and "cover" in element.get("type", "").lower().split():
            metadata.setdefault("cover_href", (element.get("href") or "").strip())
        elif tag == "item":
            manifest.append(
                _ManifestItem(
                    item_id=element.get("id", ""),
                    href=element.get("href", ""),
                    media_type=(element.get("media-type") or "").strip().lower(),
                    properties=tuple((element.get("properties") or "").split()),
                    path="",
                )
            )
        elif tag == "itemref":
            spine.append(
                {
                    "idref": element.get("idref", ""),
                    "linear": (element.get("linear") or "yes").lower(),
                    "properties": (element.get("properties") or "").split(),
                }
            )
    return metadata, manifest, spine


def _cover_resource_id(
    archive: _Archive,
    metadata: dict[str, str],
    manifest: list[_ManifestItem],
    resources: dict[str, ParsedResource],
    opf_dir: str,
) -> str | None:
    """Resolve explicit cover declarations without changing resource identities."""

    def image_resource(path: str) -> str | None:
        resource = resources.get(path)
        return (
            resource.resource_id
            if resource is not None and resource.media_type.startswith("image/")
            else None
        )

    for item in manifest:
        if "cover-image" in item.properties and (resource_id := image_resource(item.path)):
            return resource_id
    for item in manifest:
        if item.item_id == metadata.get("cover_id") and (resource_id := image_resource(item.path)):
            return resource_id

    href = metadata.get("cover_href")
    if not href:
        return None
    try:
        cover_path, fragment = _resolve_href(opf_dir, href)
    except (EpubError, ValueError):
        return None
    if resource_id := image_resource(cover_path):
        return resource_id
    if not archive.exists(cover_path):
        return None
    try:
        raw = archive.read(cover_path)
    except (zipfile.BadZipFile, NotImplementedError, zlib.error):
        return None
    if re.search(rb"<!ENTITY\s", raw, re.IGNORECASE):
        return None
    try:
        root = ET.fromstring(_normalize_html_entities(raw))
    except (ET.ParseError, LookupError, ValueError):
        return None
    if fragment:
        root = next((element for element in root.iter()
                     if element.get("id") == unquote(fragment)), None)
        if root is None:
            return None
    for element in root.iter():
        tag = _local(element.tag)
        if tag not in {"img", "image"}:
            continue
        source = (element.get("src") if tag == "img" else
                  element.get("href") or element.get("{http://www.w3.org/1999/xlink}href"))
        if not source:
            continue
        try:
            path, _ = _resolve_href(posixpath.dirname(cover_path), source)
        except (EpubError, ValueError):
            continue
        if resource_id := image_resource(path):
            return resource_id
    return None


def _parse_toc_nav(data: bytes) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return entries
    for nav in root.iter():
        if _local(nav.tag) != "nav":
            continue
        nav_type = nav.get("{http://www.idpf.org/2007/ops}type") or nav.get("type") or ""
        if nav_type and "toc" not in nav_type.split():
            continue

        def visit(element: ET.Element, parent_id: str | None = None,
                  ancestors: tuple[str, ...] = ()) -> None:
            if _local(element.tag) == "li":
                anchor = next((c for c in element if _local(c.tag) in {"a", "span"}), None)
                children = [c for c in element if _local(c.tag) in {"ol", "ul"}]
                label = collapse_whitespace(_iter_text(anchor)) if anchor is not None else ""
                node_id = f"toc-{len(entries)}"
                entries.append({"id": node_id, "parent_id": parent_id, "title": label,
                                "href": anchor.get("href", "") if anchor is not None else "",
                                "volume": " · ".join(ancestors),
                                "parent": "true" if children else "false"})
                for child in children:
                    visit(child, node_id, (*ancestors, label) if label else ancestors)
            else:
                for child in element:
                    visit(child, parent_id, ancestors)
        visit(nav)
    return entries


def _parse_toc_ncx(data: bytes) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return entries

    def visit(element: ET.Element, parent_id: str | None = None,
              ancestors: tuple[str, ...] = ()) -> None:
        if _local(element.tag) == "navPoint":
            label_node = next((c for c in element if _local(c.tag) == "navLabel"), None)
            content_node = next((c for c in element if _local(c.tag) == "content"), None)
            label = collapse_whitespace(_iter_text(label_node)) if label_node is not None else ""
            children = [c for c in element if _local(c.tag) == "navPoint"]
            node_id = f"toc-{len(entries)}"
            entries.append({"id": node_id, "parent_id": parent_id, "title": label,
                            "href": content_node.get("src", "") if content_node is not None else "",
                            "volume": " · ".join(ancestors),
                            "parent": "true" if children else "false"})
            for child in children:
                visit(child, node_id, (*ancestors, label) if label else ancestors)
        else:
            for child in element:
                visit(child, parent_id, ancestors)
    visit(root)
    return entries


def parse_epub(
    raw: bytes,
    *,
    limits: EpubLimits | None = None,
    title: str | None = None,
) -> ParsedBook:
    """解析 EPUB 字节流；返回与 TXT 相同的统一文档契约。"""

    limits = limits or EpubLimits()
    archive = _Archive(raw, limits)
    warnings: list[str] = []
    strip_ndr_auxiliary = archive.exists("OEBPS/annotations.json")

    if not archive.exists(CONTAINER_PATH):
        raise EpubError(
            "EPUB 缺少 META-INF/container.xml",
            code="EPUB_INVALID_CONTAINER",
            details={},
        )
    opf_path = _parse_container(archive.read(CONTAINER_PATH))
    if not archive.exists(opf_path):
        raise EpubError(
            "container.xml 指向的 OPF 不存在",
            code="EPUB_MISSING_OPF",
            details={"opf": opf_path},
        )

    opf_dir = posixpath.dirname(opf_path)
    metadata, manifest, spine_refs = _parse_opf(archive.read(opf_path))
    by_id = {item.item_id: item for item in manifest}

    def resolve(
        base_dir: str, href: str, *, allow_external: bool = False
    ) -> tuple[str, str | None] | None:
        try:
            return _resolve_href(base_dir, href)
        except EpubError as exc:
            if allow_external and exc.code == "EPUB_EXTERNAL_REFERENCE":
                return None
            raise

    # manifest 的包内路径
    for item in manifest:
        resolved = resolve(opf_dir, item.href, allow_external=True)
        if resolved is None:
            item.external = True
            warnings.append(f"清单项指向包外资源，已忽略：{item.href}")
            item.path = ""
        else:
            item.path = resolved[0]

    resources: dict[str, ParsedResource] = {}

    def register_resource(path: str, media_type: str) -> str | None:
        if not path or not archive.exists(path):
            return None
        media = (media_type or mimetypes.guess_type(path)[0] or "application/octet-stream").lower()
        if media.startswith(BLOCKED_MEDIA_PREFIXES):
            warnings.append(f"已忽略脚本类资源：{path}")
            return None
        if path in resources:
            return resources[path].resource_id
        payload = archive.read(path)
        resource_id = f"r{len(resources) + 1:04d}"
        resources[path] = ParsedResource(
            resource_id=resource_id,
            media_type=media,
            relative_path=path,
            sha256=hashlib.sha256(payload).hexdigest(),
            byte_size=len(payload),
        )
        return resource_id

    # 先登记非正文清单项（图片、CSS、字体等）
    for item in manifest:
        if not item.path:
            continue
        is_document = item.media_type in DOCUMENT_MEDIA_TYPES or item.media_type.startswith(
            "application/x-dtbncx"
        )
        if is_document:
            continue
        if "nav" in item.properties:
            continue
        if item.media_type.startswith(BLOCKED_MEDIA_PREFIXES):
            warnings.append(f"已忽略脚本类清单项：{item.path}")
            continue
        register_resource(item.path, item.media_type)

    # 目录（TOC）：EPUB3 nav 优先，其次 NCX；与 spine 顺序分离
    toc_entries: list[dict[str, Any]] = []
    for item in manifest:
        if "nav" in item.properties and item.path:
            nav_dir = posixpath.dirname(item.path)
            for entry in _parse_toc_nav(archive.read(item.path)):
                resolved = (resolve(nav_dir, entry["href"], allow_external=True)
                            if entry["href"] else None)
                if resolved is None:
                    toc_entries.append({**entry, "href": "", "fragment": ""})
                    continue
                toc_entries.append(
                    {**entry, "href": resolved[0], "fragment": unquote(resolved[1] or "")}
                )
    if not toc_entries:
        for item in manifest:
            if item.media_type == "application/x-dtbncx+xml" and item.path:
                ncx_dir = posixpath.dirname(item.path)
                for entry in _parse_toc_ncx(archive.read(item.path)):
                    resolved = (resolve(ncx_dir, entry["href"], allow_external=True)
                                if entry["href"] else None)
                    if resolved is None:
                        toc_entries.append({**entry, "href": "", "fragment": ""})
                        continue
                    toc_entries.append(
                        {
                            **entry,
                            "href": resolved[0],
                            "fragment": unquote(resolved[1] or ""),
                            "title": entry["title"],
                        }
                    )

    toc_titles: dict[str, str] = {}
    for entry in toc_entries:
        if entry["href"]:
            toc_titles.setdefault(entry["href"], entry["title"])

    spine_items: list[_ManifestItem] = []
    seen_spine: set[str] = set()
    for ref in spine_refs:
        item = by_id.get(ref["idref"])
        if item is None:
            warnings.append(f"spine 引用了不存在的清单项：{ref['idref']}")
            continue
        if item.item_id in seen_spine:
            continue
        seen_spine.add(item.item_id)
        if item.external:
            raise EpubError(
                "EPUB spine 引用了包外文档，无法确定阅读顺序",
                code="EPUB_EXTERNAL_REFERENCE",
                details={"itemref": ref["idref"], "href": item.href},
            )
        if ref["linear"] == "no" and "cover" in item.properties:
            continue
        item.properties = tuple(set(item.properties) | set(ref["properties"]))
        spine_items.append(item)

    if not spine_items:
        raise EpubError(
            "EPUB 的 spine 为空，无法确定阅读顺序",
            code="EPUB_EMPTY_SPINE",
            details={},
        )
    if limits.max_spine_items > 0 and len(spine_items) > limits.max_spine_items:
        raise EpubError(
            "EPUB spine 条目过多",
            code="EPUB_SPINE_LIMIT",
            details={"spine_items": len(spine_items), "max_spine_items": limits.max_spine_items},
        )

    def make_image_resolver(document_path: str):  # noqa: ANN202
        document_dir = posixpath.dirname(document_path)

        def _resolve_image(src: str) -> tuple[str, str | None, str | None]:
            """返回 ``(status, resource_id, media_type)``，status 为 ok/missing/external。"""

            try:
                resolved = _resolve_href(document_dir, src)
            except EpubError as exc:
                if exc.code == "EPUB_EXTERNAL_REFERENCE":
                    warnings.append(f"已忽略外链图片（不下载外部内容）：{src}")
                    return ("external", None, None)
                raise
            path = resolved[0]
            if not archive.exists(path):
                warnings.append(f"图片资源在包内缺失：{path}")
                return ("missing", None, None)
            media_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
            resource_id = register_resource(path, media_type)
            if resource_id is None:
                return ("missing", None, None)
            return ("ok", resource_id, resources[path].media_type)

        return _resolve_image

    # 文本装配：块之间插入合成的 "\n"（synthetic=True）
    canonical_parts: list[str] = []
    canonical_cursor = 0
    nodes: list[ParsedNode] = []
    mappings: list[ParsedMapping] = []
    chapters: list[ParsedChapter] = []
    spine_documents: list[tuple[str, _Document]] = []
    layout_normalizer = LayoutNormalizer()
    stylesheet_cache: dict[str, bytes] = {}

    def load_stylesheet(document_path: str, href: str) -> bytes | None:
        try:
            path, _fragment = _resolve_href(posixpath.dirname(document_path), href)
        except EpubError:
            return None
        if path not in resources or resources[path].media_type != "text/css":
            return None
        if resources[path].byte_size > 128 * 1024:
            return None
        if path not in stylesheet_cache:
            stylesheet_cache[path] = archive.read(path)
        return stylesheet_cache[path]

    for item in spine_items:
        if not item.path or not archive.exists(item.path):
            warnings.append(f"spine 文档缺失：{item.href}")
            continue
        document = _parse_xhtml(
            archive.read(item.path),
            item.path,
            make_image_resolver(item.path),
            strip_ndr_auxiliary=strip_ndr_auxiliary,
            layout_normalizer=layout_normalizer,
            load_css=lambda href, path=item.path: load_stylesheet(path, href),
        )
        if document.repaired_entities:
            warnings.append(f"已兼容正文中的标准 HTML 字符实体（如不换行空格）：{item.path}")
        if document.normalized_layout_groups:
            warnings.append(f"已将竖排或浮动标题的单字分段整理为连续文字：{item.path}")
        if not document.blocks:
            warnings.append(f"正文文档没有可渲染内容：{item.path}")
            continue
        spine_documents.append((item.path, document))

    # Attach navigation targets before grouping. Splitting blocks shifts only their
    # local offsets; publication aliases and ancestors keep independent targets.
    toc_by_id = {entry["id"]: entry for entry in toc_entries}
    source_documents = dict(spine_documents)
    for entry in toc_entries:
        document = source_documents.get(entry["href"])
        if document is None:
            continue
        fragment = entry.get("fragment")
        point = document.anchors.get(fragment) if fragment else (0, 0)
        if point is None:
            continue
        index, offset = point
        if index < len(document.blocks):
            block = document.blocks[index]
            if block.text and offset == len(block.text) and index + 1 < len(document.blocks):
                index, offset = index + 1, 0
        elif index == len(document.blocks) and document.blocks:
            index = len(document.blocks) - 1
            offset = len(document.blocks[index].text)
        if index < len(document.blocks):
            document.blocks[index].toc_targets.append((entry["id"], offset))

    if not strip_ndr_auxiliary:
        if grouped_by_toc := _group_by_toc(spine_documents, toc_entries, warnings):
            spine_documents = grouped_by_toc
        else:
            # TOC boundaries are authoritative, including named image-only leaves.
            # Unlisted images have already joined their chapter in _group_by_toc.
            grouped = _group_illustration_pages(spine_documents, toc_titles)
            merged_count = len(spine_documents) - len(grouped)
            if merged_count:
                warnings.append(f"已将 {merged_count} 个独立插画页并入相邻章节，图片顺序保持不变。")
            spine_documents = grouped

    # 先收集所有文本块，便于计算段间分隔符覆盖范围
    text_records: list[dict[str, Any]] = []
    for path, document in spine_documents:
        chapter_ordinal = len(chapters)
        chapter_start = canonical_cursor
        chapter_nodes: list[ParsedNode] = []
        counter = 0
        doc_source_cursor = 0
        previous_source_href = None
        for block in document.blocks:
            source_href = block.source_href or path
            if source_href != previous_source_href:
                doc_source_cursor = 0
                previous_source_href = source_href
            if block.node_type is ContentNodeType.SEPARATOR:
                for node_id, _offset in block.toc_targets:
                    toc_by_id[node_id].update(target_cp=canonical_cursor,
                                              chapter_ordinal=chapter_ordinal)
                chapter_nodes.append(
                    ParsedNode(
                        chapter_ordinal=chapter_ordinal,
                        node_id=f"n{counter:05d}",
                        node_type=ContentNodeType.SEPARATOR,
                        ordinal=counter,
                        start_cp=canonical_cursor,
                        end_cp=canonical_cursor,
                        tree_json=json.dumps({"separator": "hr"}, ensure_ascii=False),
                    )
                )
                counter += 1
                continue
            if block.is_image:
                for node_id, _offset in block.toc_targets:
                    toc_by_id[node_id].update(target_cp=canonical_cursor,
                                              chapter_ordinal=chapter_ordinal)
                if block.resource_id:
                    payload: dict[str, Any] = {
                        "resource_id": block.resource_id,
                        "media_type": block.media_type,
                        "alt": block.image_alt or "",
                    }
                    chapter_nodes.append(
                        ParsedNode(
                            chapter_ordinal=chapter_ordinal,
                            node_id=f"n{counter:05d}",
                            node_type=ContentNodeType.IMAGE,
                            ordinal=counter,
                            start_cp=canonical_cursor,
                            end_cp=canonical_cursor,
                            tree_json=json.dumps(payload, ensure_ascii=False),
                        )
                    )
                    counter += 1
                elif block.image_status == "missing":
                    warnings.append(
                        f"图片未登记或缺失：{block.missing_src or '(无 src)'}"
                    )
                # external 已在解析时告警，这里不重复。
                continue

            text = block.text
            if not text:
                continue
            if canonical_cursor > 0 and not block.continuation:
                canonical_parts.append("\n")
                canonical_cursor += 1
                doc_source_cursor += 1
            start_cp = canonical_cursor
            for node_id, offset in block.toc_targets:
                toc_by_id[node_id].update(target_cp=start_cp + offset,
                                          chapter_ordinal=chapter_ordinal)
            canonical_parts.append(text)
            canonical_cursor += len(text)
            end_cp = canonical_cursor

            payload = {}
            if block.node_type is ContentNodeType.HEADING:
                payload["level"] = block.level or 1
            if block.ruby:
                payload["ruby"] = [
                    {
                        "start_cp": start_cp + entry["start"],
                        "end_cp": start_cp + entry["end"],
                        "base": entry["base"],
                        "rt": entry["rt"],
                    }
                    for entry in block.ruby
                ]
            node = ParsedNode(
                chapter_ordinal=chapter_ordinal,
                node_id=f"n{counter:05d}",
                node_type=block.node_type,
                ordinal=counter,
                start_cp=start_cp,
                end_cp=end_cp,
                tree_json=json.dumps(payload, ensure_ascii=False) if payload else "{}",
            )
            counter += 1
            chapter_nodes.append(node)
            text_records.append(
                {
                    "node": node,
                    "chapter_ordinal": chapter_ordinal,
                    "source_href": source_href,
                    "source_start_cp": block.source_start_cp
                    if block.source_start_cp is not None else doc_source_cursor,
                    "source_end_cp": (block.source_start_cp
                                      if block.source_start_cp is not None else doc_source_cursor)
                    + len(text),
                }
            )
            doc_source_cursor += len(text)

        chapter_end = canonical_cursor
        chapter_title = document.chapter_title or toc_titles.get(path) or (
            document.headings[0] if document.headings else None
        )
        chapters.append(
            ParsedChapter(
                ordinal=chapter_ordinal,
                title=chapter_title,
                start_cp=chapter_start,
                end_cp=chapter_end,
                source_href=path,
            )
        )
        nodes.extend(chapter_nodes)

    # 章节范围：段的合成换行归属前一个章节
    for index in range(len(chapters) - 1):
        chapters[index] = ParsedChapter(
            ordinal=chapters[index].ordinal,
            title=chapters[index].title,
            start_cp=chapters[index].start_cp,
            end_cp=chapters[index + 1].start_cp,
            source_href=chapters[index].source_href,
        )

    # source_map：文本块一条记录，覆盖到下一块起点（合成换行标记 synthetic）
    chapter_by_ordinal = {chapter.ordinal: chapter for chapter in chapters}
    for index, record in enumerate(text_records):
        node: ParsedNode = record["node"]
        if index + 1 < len(text_records):
            canonical_end = text_records[index + 1]["node"].start_cp
            synthetic = canonical_end > node.end_cp
        else:
            canonical_end = node.end_cp
            synthetic = False
        mappings.append(
            ParsedMapping(
                chapter_ordinal=record["chapter_ordinal"],
                node_id=node.node_id,
                ordinal=index,
                canonical_start_cp=node.start_cp,
                canonical_end_cp=canonical_end,
                source_text_start_cp=record["source_start_cp"],
                source_text_end_cp=record["source_end_cp"],
                synthetic=synthetic,
                source_href=record["source_href"],
            )
        )
    _ = chapter_by_ordinal

    canonical_text = "".join(canonical_parts)
    if any(mapping.synthetic for mapping in mappings):
        warnings.append("EPUB 块之间的换行是导入时合成的（source_map 标记为 synthetic）。")

    resources_out = tuple(resources.values())
    if resources_out:
        warnings.append(f"已登记 {len(resources_out)} 个资源。")

    return ParsedBook(
        canonical_text=canonical_text,
        canonical_sha256=hashlib.sha256(canonical_text.encode("utf-8")).hexdigest(),
        canonical_length_cp=len(canonical_text),
        source_sha256=hashlib.sha256(raw).hexdigest(),
        format="EPUB",
        parser_version=EPUB_PARSER_VERSION,
        normalization_version=EPUB_NORMALIZATION_VERSION,
        warnings=tuple(warnings),
        chapters=tuple(chapters),
        nodes=tuple(nodes),
        mappings=tuple(mappings),
        resources=resources_out,
        encoding=None,
        encoding_confidence=None,
        toc=tuple(toc_entries),
        metadata={"title": title or metadata.get("title", "")},
        cover_resource_id=_cover_resource_id(archive, metadata, manifest, resources, opf_dir),
    )
