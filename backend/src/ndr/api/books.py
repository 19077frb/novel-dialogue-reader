"""书籍导入与阅读路由。

- ``POST /api/books/import``：multipart + 可选 encoding；202 返回 book_id 与 IMPORT job_id。
  解析在请求内同步完成并立即写入终态；引入调度器后改为后台执行，契约不变。
- ``GET /api/books``、``/books/{id}``、``/books/{id}/chapters``、``/books/{id}/content``：
  不调用模型，无 LLM 也能完整读取原文。
- ``GET /api/books/{id}/resources/{resource_id}``：只服务已登记且位于书籍包内的资源。
"""

from __future__ import annotations

import logging
from pathlib import Path
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, Query, Request, Response, UploadFile
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import Settings
from ..diagnostics import log_event
from ..domain.common import CursorPage, DataEnvelope
from ..domain.documents import (
    BookOut,
    ChapterOut,
    ChapterProcessingCompleteIn,
    ChapterProcessingCompleteOut,
    ChapterProcessingStatusIn,
    ChapterRepairsIn,
    ChapterRepairSuggestion,
    ContentResponse,
    ImportResult,
    MergeBooksIn,
    MergeResult,
    ReadingProgressIn,
    ReadingProgressOut,
)
from ..domain.enums import ErrorCode, JobState
from ..exports.annotations import parse_annotations_manifest
from ..ingest.chapter_repairs import apply_repairs, suggestions
from ..ingest.deletion import delete_book
from ..ingest.encoding import DecodeFailure
from ..ingest.epub import EpubError, EpubLimits, parse_epub
from ..ingest.query import (
    active_book_version_or_409,
    active_version,
    book_out,
    content_nodes,
    get_book_or_404,
    list_books,
    list_chapters,
    reading_chapter_title,
)
from ..ingest.resources import get_resource_or_404, read_resource_bytes
from ..ingest.service import persist_parsed, record_failed_import
from ..ingest.toc import set_filter_titles
from ..ingest.txt import parse_txt
from ..ingest.volumes import merge_books, merge_files
from ..storage.chapter_status import complete_chapter_automatically
from ..storage.models import Annotation, BookVersion, Chapter, Job, Quote
from ..storage.transactions import apply_versioned_update, transaction
from .deps import get_session
from .errors import ApiError, current_request_id
from .pagination import parse_limit

router = APIRouter(prefix="/books", tags=["books"])

TXT_SUFFIX = ".txt"
EPUB_SUFFIX = ".epub"
SUPPORTED_SUFFIXES = (TXT_SUFFIX, EPUB_SUFFIX)
MAX_IMPORT_BYTES_FALLBACK = 0


@router.delete("/{book_id}", status_code=204, summary="永久删除书籍、关联记录与独占文件")
def delete_book_route(request: Request, book_id: str) -> Response:
    try:
        delete_book(request.app.state.session_factory, request.app.state.settings, book_id)
    except OSError as exc:
        raise ApiError(
            ErrorCode.VALIDATION_ERROR,
            "删除时无法移动书籍文件，请关闭占用文件的程序或检查数据目录权限后重试",
            details={"book_id": book_id, "reason": str(exc)},
            status_code=503,
        ) from exc
    return Response(status_code=204)


def _epub_limits(settings: Settings) -> EpubLimits:
    return EpubLimits(
        max_entries=getattr(settings, "max_epub_entries", 0),
        max_total_uncompressed_bytes=getattr(
            settings, "max_epub_total_uncompressed_bytes", 0
        ),
        max_entry_uncompressed_bytes=getattr(settings, "max_epub_entry_bytes", 0),
        max_spine_items=getattr(settings, "max_epub_spine_items", 0),
    )


def _read_upload(file: UploadFile, settings: Settings) -> tuple[str, bytes]:
    filename = file.filename or f"upload{TXT_SUFFIX}"
    suffix = Path(filename).suffix.lower()
    if suffix not in SUPPORTED_SUFFIXES:
        raise ApiError(
            ErrorCode.UNSUPPORTED_MEDIA_TYPE,
            "只支持 .txt 与 .epub 文件",
            details={"filename": filename, "supported": list(SUPPORTED_SUFFIXES)},
            status_code=415,
        )

    max_bytes = getattr(settings, "max_import_bytes", MAX_IMPORT_BYTES_FALLBACK)
    # 同步路由在工作线程运行；解析/写入不能阻塞阅读请求的事件循环。
    raw = file.file.read(max_bytes + 1 if max_bytes > 0 else -1)
    if not raw:
        raise ApiError.validation("文件为空，无法导入", filename=filename)
    if max_bytes > 0 and len(raw) > max_bytes:
        raise ApiError(
            ErrorCode.PAYLOAD_TOO_LARGE,
            "文件超过导入上限",
            details={"size_bytes": len(raw), "max_bytes": max_bytes},
            status_code=413,
        )
    return filename, raw


def _parse_upload(filename, raw, settings, encoding, title=None):
    if Path(filename).suffix.lower() == EPUB_SUFFIX:
        parsed = parse_epub(raw, title=title, limits=_epub_limits(settings))
        return parsed, parse_annotations_manifest(raw)
    return parse_txt(raw, encoding=encoding, title=title), None


@router.post("/merge", response_model=DataEnvelope[MergeResult], summary="按顺序合并书架分卷")
def merge_books_route(request: Request, payload: MergeBooksIn) -> DataEnvelope[MergeResult]:
    state = request.app.state
    result = merge_books(state.session_factory, state.settings, payload)
    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.post("/merge-files", response_model=DataEnvelope[MergeResult],
             summary="按顺序合并多份 TXT 或 EPUB 文件")
def merge_files_route(
    request: Request,
    files: list[UploadFile] = File(..., min_length=2),
    title: str = Form(..., min_length=1, max_length=512),
    request_id: UUID = Form(...),
    titles: list[str] | None = Form(default=None, description="按文件顺序提供各卷标题"),
    encoding: str | None = Form(default=None, description="TXT 编码，留空逐文件检测"),
) -> DataEnvelope[MergeResult]:
    if titles and (len(titles) != len(files) or any(len(label) > 512 for label in titles)):
        raise ApiError.validation("请为每个文件提供一个卷名，每个卷名最多 512 字")
    state = request.app.state

    def uploads():
        for i, file in enumerate(files):
            try:
                filename, raw = _read_upload(file, state.settings)
                parsed, manifest = _parse_upload(filename, raw, state.settings, encoding)
            except (ApiError, DecodeFailure, EpubError) as exc:
                error = exc if isinstance(exc, ApiError) else ApiError.validation(str(exc))
                raise ApiError(error.code, f"第 {i + 1} 卷（{file.filename}）：{error.message}",
                               status_code=error.status_code, details={"volume": i + 1}) from exc
            yield filename, titles[i] if titles else "", raw, parsed, manifest

    result = merge_files(state.session_factory, state.settings, title=title,
                         request_id=request_id, uploads=uploads())
    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.post(
    "/import",
    status_code=202,
    response_model=DataEnvelope[ImportResult],
    summary="导入 TXT/EPUB（202 + IMPORT 任务）",
)
def import_book(
    request: Request,
    file: UploadFile = File(..., description="TXT 或 EPUB 文件"),
    encoding: str | None = Form(default=None, description="显式编码；留空自动检测（仅 TXT）"),
    title: str | None = Form(default=None, description="书名；留空用文件内元数据或文件名"),
) -> DataEnvelope[ImportResult]:
    settings: Settings = request.app.state.settings
    filename, raw = _read_upload(file, settings)
    factory = request.app.state.session_factory
    try:
        # 解码、ZIP/XML/JSON 解析不占共享写队列；去重与写入仍在同一事务内。
        parsed, annotations_manifest = _parse_upload(filename, raw, settings, encoding, title)
        with transaction(factory) as session:
            outcome = persist_parsed(
                session,
                settings,
                filename=filename,
                raw=raw,
                parsed=parsed,
                annotations_manifest=annotations_manifest,
            )
            result = ImportResult(
                book_id=outcome.book.id,
                book_version_id=outcome.version.id,
                job_id=outcome.job.id,
                format=outcome.book.format,
                import_status=outcome.book.import_status,
                encoding=outcome.parsed.encoding,
                encoding_confidence=outcome.parsed.encoding_confidence,
                chapter_count=int(
                    session.scalar(
                        select(func.count())
                        .select_from(Chapter)
                        .where(
                            Chapter.book_version_id == outcome.version.id,
                        )
                    )
                    or 0
                ),
                chapter_repairs_applied=outcome.chapter_repairs_applied,
                quote_repairs_applied=outcome.quote_repairs_applied,
                node_count=len(outcome.parsed.nodes),
                resource_count=len(outcome.parsed.resources),
                canonical_length_cp=outcome.parsed.canonical_length_cp,
                reused_book=outcome.reused_book,
                reused_version=outcome.reused_version,
                warnings=list(outcome.parsed.warnings),
            )
    except DecodeFailure as exc:
        # 失败也留痕：返回 422 时带上 job_id，便于用户/前端查询失败原因。
        with transaction(factory) as session:
            job = record_failed_import(
                session,
                message=str(exc),
                filename=filename,
                requested_encoding=encoding,
                stage="decode",
            )
            job_id = job.id
        log_event("import_failed", level=logging.WARNING,
                  job_id=job_id, stage="decode", code="DECODE_FAILED",
                  request_id=current_request_id(request))
        raise ApiError(
            ErrorCode.VALIDATION_ERROR,
            str(exc),
            details={"job_id": job_id, **exc.details},
            status_code=422,
        ) from exc
    except EpubError as exc:
        with transaction(factory) as session:
            job = record_failed_import(
                session,
                message=str(exc),
                filename=filename,
                requested_encoding=None,
                stage="epub_structure",
            )
            job_id = job.id
        log_event("import_failed", level=logging.WARNING,
                  job_id=job_id, stage="epub_structure", code=exc.code,
                  request_id=current_request_id(request))
        raise ApiError(
            ErrorCode.VALIDATION_ERROR,
            str(exc),
            details={"job_id": job_id, "reason_code": exc.code, **exc.details},
            status_code=422,
        ) from exc

    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.get("", response_model=DataEnvelope[CursorPage[BookOut]], summary="书籍列表")
def list_books_route(
    request: Request,
    limit: int | None = Query(default=None, ge=1, le=200),
    cursor: str | None = Query(default=None),
    session: Session = Depends(get_session),
) -> DataEnvelope[CursorPage[BookOut]]:
    effective_limit = parse_limit(limit)
    items, next_cursor = list_books(session, limit=effective_limit, cursor=cursor)
    page = CursorPage[BookOut](items=items, next_cursor=next_cursor)
    return DataEnvelope(data=page, request_id=current_request_id(request))


@router.get("/{book_id}", response_model=DataEnvelope[BookOut], summary="书籍详情")
def get_book_route(
    request: Request,
    book_id: str,
    session: Session = Depends(get_session),
) -> DataEnvelope[BookOut]:
    book = get_book_or_404(session, book_id)
    return DataEnvelope(
        data=book_out(
            book,
            active_version(session, book),
            reading_chapter_title(session, book),
        ),
        request_id=current_request_id(request),
    )


@router.get(
    "/{book_id}/chapters",
    response_model=DataEnvelope[list[ChapterOut]],
    summary="目录（按 ordinal，EPUB 为 spine 顺序）",
)
def list_chapters_route(
    request: Request,
    book_id: str,
    session: Session = Depends(get_session),
) -> DataEnvelope[list[ChapterOut]]:
    _, version = active_book_version_or_409(session, book_id)
    return DataEnvelope(
        data=list_chapters(session, version),
        request_id=current_request_id(request),
    )


@router.get(
    "/{book_id}/chapter-repairs",
    response_model=DataEnvelope[list[ChapterRepairSuggestion]],
)
def chapter_repair_suggestions_route(
    request: Request,
    book_id: str,
    session: Session = Depends(get_session),
) -> DataEnvelope[list[ChapterRepairSuggestion]]:
    return DataEnvelope(data=suggestions(session, book_id), request_id=current_request_id(request))


@router.get("/{book_id}/processing-status", response_model=DataEnvelope[dict[str, int]])
def processing_status_route(
    request: Request,
    book_id: str,
    session: Session = Depends(get_session),
) -> DataEnvelope[dict[str, int]]:
    get_book_or_404(session, book_id)
    active = (
        session.scalar(
            select(func.count(Job.id)).where(
                Job.book_id == book_id,
                Job.state.in_((JobState.QUEUED, JobState.RUNNING, JobState.PAUSING)),
            )
        )
        or 0
    )
    return DataEnvelope(data={"active_jobs": active}, request_id=current_request_id(request))


@router.post("/{book_id}/chapter-repairs", response_model=DataEnvelope[list[ChapterOut]])
def chapter_repair_route(
    request: Request,
    book_id: str,
    payload: ChapterRepairsIn,
) -> DataEnvelope[list[ChapterOut]]:
    with transaction(request.app.state.session_factory) as session:
        version = apply_repairs(session, book_id, payload)
        session.flush()
        result = list_chapters(session, version)
    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.put(
    "/{book_id}/chapters/{chapter_id}/processing-status",
    response_model=DataEnvelope[ChapterOut],
    summary="手动设置章节完成标记或恢复自动更新",
)
def set_chapter_processing_status_route(
    request: Request, book_id: str, chapter_id: str, payload: ChapterProcessingStatusIn,
) -> DataEnvelope[ChapterOut]:
    with transaction(request.app.state.session_factory) as session:
        get_book_or_404(session, book_id)
        version = session.get(BookVersion, payload.book_version_id)
        if version is None or version.book_id != book_id:
            raise ApiError.validation("book_version_id 不属于该书籍")
        chapter = session.get(Chapter, chapter_id)
        if chapter is None or chapter.book_version_id != version.id:
            raise ApiError.not_found("章节不存在或不属于指定书籍版本")
        chapter.processing_status_override = payload.dialogue_processed
        if payload.dialogue_processed is not None:
            chapter.dialogue_processed = payload.dialogue_processed
        result = ChapterOut(
            id=chapter.id, ordinal=chapter.ordinal, title=chapter.title,
            start_cp=chapter.start_cp, end_cp=chapter.end_cp, source_href=chapter.source_href,
            dialogue_processed=chapter.dialogue_processed,
            processing_status_override=chapter.processing_status_override,
        )
        set_filter_titles(version, [result])
    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.post(
    "/{book_id}/chapters/{chapter_id}/processing-complete",
    response_model=DataEnvelope[ChapterProcessingCompleteOut],
    summary="确认并发窗口已覆盖整章并标记为已处理",
)
def complete_chapter_processing_route(
    request: Request,
    book_id: str,
    chapter_id: str,
    payload: ChapterProcessingCompleteIn,
) -> DataEnvelope[ChapterProcessingCompleteOut]:
    """自动完成要求完整标注覆盖；手动指定的完成标记优先，不改任务状态。"""

    factory = request.app.state.session_factory
    with transaction(factory) as session:
        book = get_book_or_404(session, book_id)
        version = session.get(BookVersion, payload.book_version_id)
        if version is None or version.book_id != book.id:
            raise ApiError.validation(
                "book_version_id 不属于该书籍",
                book_id=book_id,
                book_version_id=payload.book_version_id,
            )
        chapter = session.get(Chapter, chapter_id)
        if chapter is None or chapter.book_version_id != version.id:
            raise ApiError.not_found(
                "章节不存在或不属于指定书籍版本",
                book_id=book_id,
                chapter_id=chapter_id,
            )

        quote_count = int(
            session.scalar(
                select(func.count(Quote.id)).where(
                    Quote.chapter_id == chapter.id,
                    Quote.nesting_depth == 0,
                )
            )
            or 0
        )
        annotated_quote_count = int(
            session.scalar(
                select(func.count(Quote.id))
                .select_from(Quote)
                .join(Annotation, Annotation.quote_id == Quote.id)
                .where(
                    Quote.chapter_id == chapter.id,
                    Quote.nesting_depth == 0,
                )
            )
            or 0
        )
        if annotated_quote_count != quote_count and chapter.processing_status_override is None:
            raise ApiError(
                ErrorCode.RESOURCE_CONFLICT,
                "章节仍有未处理对白，不能标记为已处理",
                details={
                    "chapter_id": chapter.id,
                    "quote_count": quote_count,
                    "annotated_quote_count": annotated_quote_count,
                },
                status_code=409,
            )
        complete_chapter_automatically(session, chapter)
        result = ChapterProcessingCompleteOut(
            chapter_id=chapter.id,
            dialogue_processed=chapter.dialogue_processed,
            quote_count=quote_count,
            annotated_quote_count=annotated_quote_count,
        )
    return DataEnvelope(data=result, request_id=current_request_id(request))


@router.get(
    "/{book_id}/content",
    response_model=DataEnvelope[ContentResponse],
    summary="结构化正文节点（章节或码点范围）",
)
def content_route(
    request: Request,
    book_id: str,
    chapter_id: str | None = Query(default=None),
    start_cp: int | None = Query(default=None, ge=0),
    end_cp: int | None = Query(default=None, ge=1),
    limit: int | None = Query(default=None, ge=1, le=2000),
    cursor: str | None = Query(default=None),
    session: Session = Depends(get_session),
) -> DataEnvelope[ContentResponse]:
    settings: Settings = request.app.state.settings
    book, version = active_book_version_or_409(session, book_id)
    response = content_nodes(
        session,
        settings,
        book=book,
        version=version,
        chapter_id=chapter_id,
        start_cp=start_cp,
        end_cp=end_cp,
        limit=parse_limit(limit, default=500, maximum=2000),
        cursor=cursor,
    )
    return DataEnvelope(data=response, request_id=current_request_id(request))


@router.get(
    "/{book_id}/resources/{resource_id}",
    summary="受控资源（图片等，独立响应体）",
    response_class=Response,
)
def get_resource_route(
    request: Request,
    book_id: str,
    resource_id: str,
    session: Session = Depends(get_session),
) -> Response:
    settings: Settings = request.app.state.settings
    book = get_book_or_404(session, book_id)
    resource, version = get_resource_or_404(session, book, resource_id)
    payload = read_resource_bytes(settings, book, version, resource)

    name = Path(resource.relative_path).name or resource.resource_id
    ascii_name = name.encode("ascii", "ignore").decode("ascii") or "resource"
    disposition = f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"
    return Response(
        content=payload,
        media_type=resource.media_type or "application/octet-stream",
        headers={
            "Content-Disposition": disposition,
            "Cache-Control": "private, max-age=600",
            "X-Resource-Sha256": resource.sha256,
        },
    )


@router.put(
    "/{book_id}/reading-progress",
    response_model=DataEnvelope[ReadingProgressOut],
    summary="保存阅读位置与阅读模式（不调用模型）",
)
def save_reading_progress_route(
    request: Request,
    book_id: str,
    payload: ReadingProgressIn,
) -> DataEnvelope[ReadingProgressOut]:
    """保存最后阅读位置：只写数据库，不触发任何模型调用。"""

    factory = request.app.state.session_factory
    with transaction(factory) as session:
        book = get_book_or_404(session, book_id)
        version = session.get(BookVersion, payload.book_version_id)
        if version is None or version.book_id != book.id:
            raise ApiError.validation(
                "book_version_id 不属于该书籍",
                book_id=book_id,
                book_version_id=payload.book_version_id,
            )
        if payload.read_position_cp > version.canonical_length_cp:
            raise ApiError.validation(
                "阅读位置超出该版本正文范围",
                read_position_cp=payload.read_position_cp,
                canonical_length_cp=version.canonical_length_cp,
            )
        if payload.read_position_chapter_id is not None:
            chapter = session.get(Chapter, payload.read_position_chapter_id)
            cp = payload.read_position_cp
            # 章尾可以有起止位置都等于 end_cp 的图片。
            if (chapter is None or chapter.book_version_id != version.id
                    or not chapter.start_cp <= cp <= chapter.end_cp):
                raise ApiError.validation("阅读位置与所选章节不匹配，请刷新目录后重试")
        new_version = apply_versioned_update(
            session,
            book,
            expected_version=payload.expected_version,
            changes={
                "read_position_cp": payload.read_position_cp,
                "read_position_version_id": version.id,
                "read_position_chapter_id": payload.read_position_chapter_id,
                "reading_mode": payload.reading_mode,
            },
        )
        result = ReadingProgressOut(
            book_id=book.id,
            book_version_id=version.id,
            read_position_cp=book.read_position_cp,
            read_position_chapter_id=book.read_position_chapter_id,
            reading_mode=book.reading_mode,
            version=new_version,
        )
    return DataEnvelope(data=result, request_id=current_request_id(request))
