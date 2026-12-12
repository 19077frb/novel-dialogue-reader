"""Bind publication navigation to stored chapters without changing text or identities."""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

from ..domain.documents import ChapterOut
from ..storage.models import BookVersion, Chapter
from .document import ParsedBook

VOLUME_PARSER = "volumes-1"


def volume_roots(version: BookVersion) -> list[dict]:
    """卷首节点按阅读顺序排列，再次合卷时保留内层卷界。"""
    if version.parser_version != VOLUME_PARSER:
        return []
    return [
        node for node in json.loads(version.toc_json or "[]")
        if node["id"].rsplit("/", 1)[-1].startswith("volume-")
        and node.get("target_cp") is not None
    ]


def volume_starts(version: BookVersion) -> dict[int, str]:
    return {node["target_cp"]: node["title"] for node in volume_roots(version)}


def set_filter_titles(version: BookVersion, chapters: Sequence[ChapterOut]) -> None:
    """Only strip the labels prepended by assembly, never split a publisher's title."""
    roots = iter(volume_roots(version))
    root = next(roots, None)
    if not root:
        return
    prefixes = []
    for chapter in chapters:
        while root and root["target_cp"] <= chapter.start_cp:
            depth = root["id"].count("/")
            prefixes[depth:] = [root["title"] + " · "]
            root = next(roots, None)
        title = chapter.title or ""
        for prefix in prefixes:
            title = title.removeprefix(prefix)
        chapter.filter_title = title


def bind_toc(parsed: ParsedBook, chapters: Sequence[Chapter]) -> list[dict[str, Any]]:
    """Bind exact parsed targets to current ranges, including manually merged chapters."""
    by_ordinal = {chapter.ordinal: chapter for chapter in chapters}
    result = []
    for entry in parsed.toc:
        target = entry.get("target_cp")
        chapter = None
        if target is not None:
            candidate = by_ordinal.get(entry.get("chapter_ordinal"))
            if candidate is not None and candidate.start_cp <= target <= candidate.end_cp:
                chapter = candidate
            else:
                chapter = next((c for c in chapters if c.start_cp <= target < c.end_cp), None)
                if chapter is None:
                    chapter = next((c for c in chapters
                                    if c.start_cp == c.end_cp == target), None)
        result.append({"id": entry["id"], "parent_id": entry.get("parent_id"),
                       "title": entry["title"], "chapter_id": chapter.id if chapter else None,
                       "target_cp": target if chapter else None})
    return result
