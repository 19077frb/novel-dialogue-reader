"""书籍与内容的读取路径。

只读查询：书籍列表/详情、目录、正文节点。正文文本来自版本 canonical 文件，
节点通过 ``[start_cp, end_cp)`` 切片返回，前端不需要自己猜偏移。
"""

from __future__ import annotations

import json
import threading
from collections import OrderedDict

from sqlalchemy import case, or_, select, tuple_
from sqlalchemy.orm import Session

from ..api.errors import ApiError
from ..api.pagination import chronological_cursor, decode_cursor, encode_cursor
from ..config import Settings
from ..domain.documents import (
    BookOut,
    BookVersionOut,
    ChapterOut,
    ContentNodeOut,
    ContentResponse,
)
from ..domain.enums import ContentNodeType, ErrorCode
from ..json_values import json_object
from ..storage.models import Book, BookVersion, Chapter, ContentNode
from ..storage.paths import resolve_within
from .toc import set_filter_titles


def version_out(version: BookVersion) -> BookVersionOut:
    try:
        warnings = json.loads(version.warnings_json or "[]")
    except json.JSONDecodeError:
        warnings = []
    return BookVersionOut(
        id=version.id,
        encoding=version.encoding,
        parser_version=version.parser_version,
        normalization_version=version.normalization_version,
        canonical_sha256=version.canonical_sha256,
        canonical_length_cp=version.canonical_length_cp,
        warnings=[str(item) for item in warnings],
        toc=json.loads(version.toc_json) if version.toc_json is not None else None,
        cover_resource_id=version.cover_resource_id,
        created_at=version.created_at,
    )


def book_out(
    book: Book, version: BookVersion | None, last_read_title: str | None = None
) -> BookOut:
    return BookOut(
        id=book.id,
        title=book.title,
        format=book.format,
        source_sha256=book.source_sha256,
        import_status=book.import_status,
        read_position_cp=book.read_position_cp,
        read_position_version_id=book.read_position_version_id,
        read_position_chapter_id=book.read_position_chapter_id,
        last_read_chapter_title=last_read_title,
        reading_mode=book.reading_mode,
        version=book.version,
        active_version_id=book.active_version_id,
        active_version=version_out(version) if version is not None else None,
        created_at=book.created_at,
        updated_at=book.updated_at,
    )


def active_version(session: Session, book: Book) -> BookVersion | None:
    if book.active_version_id is None:
        return None
    return session.get(BookVersion, book.active_version_id)


def get_book_or_404(session: Session, book_id: str) -> Book:
    book = session.get(Book, book_id)
    if book is None:
        raise ApiError.not_found("书籍不存在", book_id=book_id)
    return book


def active_book_version_or_409(session: Session, book_id: str) -> tuple[Book, BookVersion]:
    book = get_book_or_404(session, book_id)
    version = active_version(session, book)
    if version is None:
        raise ApiError(
            ErrorCode.NOT_FOUND,
            "书籍还没有可用版本",
            details={"book_id": book_id},
            status_code=409,
        )
    return book, version


def _reading_title():
    """按章节主键续读。旧记录只在位置非零时匹配文字区间。"""
    title = select(Chapter.title).where(
        Chapter.book_version_id == Book.active_version_id
    ).correlate(Book)
    explicit = title.where(Chapter.id == Book.read_position_chapter_id)
    legacy = title.where(or_(
        Book.read_position_cp == 0,
        (Chapter.start_cp <= Book.read_position_cp) & (Book.read_position_cp < Chapter.end_cp),
    )).order_by(Chapter.ordinal).limit(1)
    return case(
        (Book.read_position_version_id.is_distinct_from(Book.active_version_id), None),
        (Book.read_position_chapter_id.is_not(None), explicit.scalar_subquery()),
        else_=legacy.scalar_subquery(),
    )


def reading_chapter_title(session: Session, book: Book) -> str | None:
    if not book.read_position_version_id or book.read_position_version_id != book.active_version_id:
        return None
    return session.scalar(select(_reading_title()).select_from(Book).where(Book.id == book.id))


def list_books(
    session: Session, *, limit: int, cursor: str | None
) -> tuple[list[BookOut], str | None]:
    stmt = select(Book, _reading_title()).order_by(Book.created_at, Book.id).limit(limit + 1)
    if cursor:
        stmt = stmt.where(chronological_cursor(session, Book, cursor))
    pairs = session.execute(stmt).all()
    rows = [pair[0] for pair in pairs]
    titles = {pair[0].id: pair[1] for pair in pairs}
    has_more = len(rows) > limit
    rows = rows[:limit]
    versions = (
        {
            row.id: row
            for row in session.scalars(
                select(BookVersion).where(
                    BookVersion.id.in_(
                        [book.active_version_id for book in rows if book.active_version_id]
                    )
                )
            )
        }
        if rows
        else {}
    )
    items = [
        book_out(book, versions.get(book.active_version_id), titles.get(book.id)) for book in rows
    ]
    next_cursor = (
        encode_cursor([rows[-1].created_at.isoformat(), rows[-1].id]) if has_more and rows else None
    )
    return items, next_cursor


def list_chapters(session: Session, version: BookVersion) -> list[ChapterOut]:
    stmt = (
        select(
            Chapter.id, Chapter.ordinal, Chapter.title, Chapter.start_cp, Chapter.end_cp,
            Chapter.source_href, Chapter.dialogue_processed, Chapter.processing_status_override,
        )
        .where(Chapter.book_version_id == version.id)
        .order_by(Chapter.ordinal)
    )
    chapters = [ChapterOut.model_validate(row) for row in session.execute(stmt).mappings()]
    set_filter_titles(version, chapters)
    return chapters


def processed_chapter_ids(session: Session, version_id: str) -> set[str]:
    """直接读取章节持久状态；旧任务只在数据库迁移时做一次性回填。"""

    stmt = select(Chapter.id).where(
        Chapter.book_version_id == version_id,
        Chapter.dialogue_processed.is_(True),
    )
    return set(session.scalars(stmt))


# canonical 文本按文件身份（路径 + mtime + 大小）做进程内缓存：导出/估算会反复读取。
_TEXT_CACHE_LIMIT = 4
_text_lock = threading.Lock()
_cached_texts: OrderedDict[tuple[str, int, int], str] = OrderedDict()


def load_canonical_text(settings: Settings, version: BookVersion) -> str:
    if not version.canonical_path:
        raise ApiError(
            ErrorCode.NOT_FOUND,
            "该版本没有 canonical 全文（可能尚未完成导入）",
            details={"book_version_id": version.id},
            status_code=409,
        )
    path = resolve_within(settings, version.canonical_path)
    if not path.exists():
        raise ApiError(
            ErrorCode.NOT_FOUND,
            "canonical 全文文件缺失，请重新导入该书籍",
            details={"book_version_id": version.id},
            status_code=409,
        )
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _text_lock:
        cached = _cached_texts.get(key)
        if cached is not None:
            _cached_texts.move_to_end(key)
            return cached
    text = path.read_text(encoding="utf-8")
    with _text_lock:
        _cached_texts[key] = text
        while len(_cached_texts) > _TEXT_CACHE_LIMIT:
            _cached_texts.popitem(last=False)
    return text


def content_nodes(
    session: Session,
    settings: Settings,
    *,
    book: Book,
    version: BookVersion,
    chapter_id: str | None,
    start_cp: int | None,
    end_cp: int | None,
    limit: int,
    cursor: str | None,
) -> ContentResponse:
    """按章节或码点范围返回正文节点；``next_cursor`` 可直接作为下一次的 cursor。"""

    canonical_length = version.canonical_length_cp
    chapter: Chapter | None = None
    if chapter_id is not None:
        chapter = session.get(Chapter, chapter_id)
        if chapter is None or chapter.book_version_id != version.id:
            raise ApiError.not_found("章节不存在或不属于当前版本", chapter_id=chapter_id)
        range_start, range_end = chapter.start_cp, chapter.end_cp
        if start_cp is not None:
            if not chapter.start_cp <= start_cp < chapter.end_cp:
                raise ApiError.validation("续读位置不在所选章节内")
            anchor = session.scalar(
                select(ContentNode.start_cp)
                .where(
                    ContentNode.chapter_id == chapter.id,
                    ContentNode.start_cp <= start_cp,
                )
                .order_by(ContentNode.start_cp.desc())
                .limit(1)
            )
            range_start = anchor if anchor is not None else chapter.start_cp
    else:
        range_start = 0 if start_cp is None else start_cp
        range_end = canonical_length if end_cp is None else end_cp

    seek = None
    if cursor:
        parts = decode_cursor(cursor)
        try:
            if len(parts) == 1:
                range_start = max(range_start, int(parts[0]))
            elif len(parts) == 4:
                seek = (int(parts[0]), int(parts[1]), int(parts[2]), str(parts[3]))
                range_start = max(range_start, seek[0])
            else:
                raise ValueError("Unexpected cursor size")
        except (TypeError, ValueError) as exc:
            raise ApiError.validation("cursor 内容不合法") from exc

    if range_start < 0 or range_end > canonical_length or range_start > range_end:
        raise ApiError.validation(
            "范围不合法",
            start_cp=range_start,
            end_cp=range_end,
            canonical_length_cp=canonical_length,
        )
    # 允许空范围（例如只有插图的 EPUB，canonical 长度为 0；或零长度章节）：
    # 返回该范围内的零长度节点（图片/分隔符），而不是报错。

    stmt = (
        select(
            ContentNode.id, ContentNode.node_id, ContentNode.node_type, ContentNode.ordinal,
            ContentNode.start_cp, ContentNode.end_cp, ContentNode.tree_json,
            ContentNode.chapter_id, Chapter.ordinal.label("chapter_ordinal"),
        )
        .join(Chapter, ContentNode.chapter_id == Chapter.id)
        .where(Chapter.book_version_id == version.id)
        .where(ContentNode.start_cp >= range_start)
        .where(ContentNode.end_cp <= range_end)
        .order_by(ContentNode.start_cp, Chapter.ordinal, ContentNode.ordinal, ContentNode.id)
        .limit(limit + 1)
    )
    if chapter is not None:
        stmt = stmt.where(ContentNode.chapter_id == chapter.id)
    if seek is not None:
        stmt = stmt.where(
            tuple_(ContentNode.start_cp, Chapter.ordinal, ContentNode.ordinal, ContentNode.id)
            > seek
        )
    rows = session.execute(stmt).all()
    has_more = len(rows) > limit
    rows = rows[:limit]

    text = load_canonical_text(settings, version)
    nodes = []
    for node in rows:
        fragment = text[node.start_cp : node.end_cp]
        payload = {} if node.tree_json == "{}" else json_object(node.tree_json)
        if node.node_type in (ContentNodeType.PARAGRAPH, ContentNodeType.HEADING):
            # 新节点只保存附加信息；旧版本已经保存的字段原样返回。
            payload.setdefault("text", fragment)
        nodes.append(ContentNodeOut(
            node_id=node.node_id,
            node_type=node.node_type,
            ordinal=node.ordinal,
            start_cp=node.start_cp,
            end_cp=node.end_cp,
            chapter_id=node.chapter_id,
            chapter_ordinal=node.chapter_ordinal,
            text=fragment,
            payload=payload,
        ))
    next_cursor = None
    if has_more and rows:
        last = rows[-1]
        next_cursor = encode_cursor([last.start_cp, last.chapter_ordinal, last.ordinal, last.id])
    return ContentResponse(
        book_id=book.id,
        book_version_id=version.id,
        canonical_length_cp=canonical_length,
        chapter_id=chapter.id if chapter is not None else None,
        start_cp=range_start,
        end_cp=range_end,
        nodes=nodes,
        next_cursor=next_cursor,
    )
