"""Transactional multi-volume import from the shelf or isolated file imports."""

from __future__ import annotations

import hashlib
import json
import shutil
import zipfile
from collections.abc import Iterable
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from itertools import count
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..api.errors import ApiError
from ..config import Settings
from ..domain.documents import MergeBooksIn, MergeResult, VolumeIn
from ..domain.enums import BookFormat, ErrorCode, ImportStatus, JobKind, JobState, ReadingMode
from ..storage.base import Base, new_id
from ..storage.engine import create_db_engine
from ..storage.models import Book, BookVersion, Job, Resource, TextMapping
from ..storage.paths import (
    book_dir,
    book_source_path,
    to_relative,
    version_canonical_path,
)
from ..storage.transactions import admission_transaction
from .document import ParsedBook
from .epub import EpubError
from .query import active_book_version_or_409, load_canonical_text
from .resources import registered_bytes, resource_archive
from .service import persist_parsed
from .toc import VOLUME_PARSER
from .volume_copy import Volume, VolumeCopy


@dataclass
class MergeTarget:
    book: Book
    version: BookVersion
    result: MergeResult
    key: str
    digest: str
    parts: list[Volume] = field(default_factory=list)
    resources: dict[tuple[str, str], Resource] = field(default_factory=dict)


@contextmanager
def _context(number: int):
    try:
        yield
    except ApiError as exc:
        raise ApiError(
            exc.code,
            f"第 {number} 卷：{exc.message}",
            status_code=exc.status_code,
            details={**exc.details, "volume": number},
        ) from exc
    except (OSError, ValueError, EpubError, zipfile.BadZipFile) as exc:
        raise ApiError.validation(
            f"第 {number} 卷：无法核对原文或插图，请检查文件后重试", volume=number
        ) from exc


@contextmanager
def _file_errors():
    try:
        yield
    except OSError as exc:
        raise ApiError(
            ErrorCode.RESOURCE_CONFLICT,
            "无法写入合卷文件，请检查磁盘空间和数据目录权限，关闭占用文件的程序后重试",
            status_code=503,
        ) from exc


def merge_files(
    factory,
    settings: Settings,
    *,
    title: str,
    request_id: UUID,
    uploads: Iterable[tuple[str, str, bytes, ParsedBook, dict | None]],
) -> MergeResult:
    """Use the same repairs and annotation restoration as a regular import, off the main writer."""
    with _file_errors(), TemporaryDirectory(prefix="ndr-volumes-") as tmp:
        private = settings.model_copy(update={"data_dir": Path(tmp)})
        engine = create_db_engine(private)
        try:
            Base.metadata.create_all(engine)
            with (
                Session(engine, autoflush=False, expire_on_commit=False) as staged,
                factory() as library,
            ):
                volumes = []
                fingerprints = {}
                warnings = []
                for i, (filename, label, raw, parsed, manifest) in enumerate(uploads, 1):
                    with _context(i):
                        if parsed.source_sha256 in fingerprints:
                            raise ApiError.validation("同一个文件只能添加一次，请移除重复的卷")
                        fingerprints[parsed.source_sha256] = parsed.canonical_sha256
                        # Identical bytes AND canonical text. Never infer identity from a title.
                        pair = library.execute(
                            select(Book, BookVersion)
                            .join(BookVersion, BookVersion.id == Book.active_version_id)
                            .where(
                                Book.source_sha256 == parsed.source_sha256,
                                BookVersion.canonical_sha256 == parsed.canonical_sha256,
                            )
                        ).first()
                        if pair:
                            book, version = pair
                        else:
                            outcome = persist_parsed(
                                staged,
                                private,
                                filename=filename,
                                raw=raw,
                                parsed=parsed,
                                annotations_manifest=manifest,
                            )
                            staged.commit()
                            book, version = outcome.book, outcome.version
                            progress = json.loads(outcome.job.progress_json)
                            unmatched = progress.get("restored_annotations", {}).get("unmatched", 0)
                            if unmatched:
                                warnings.append(
                                    f"第 {i} 卷有 {unmatched} 条标注无法匹配原文，已略过。"
                                )
                        volumes.append(
                            VolumeIn(
                                book_id=book.id,
                                book_version_id=version.id,
                                title=label.strip() or Path(filename).stem[:512],
                            )
                        )
                request = MergeBooksIn(title=title, request_id=request_id, volumes=volumes)
                return merge_books(
                    factory,
                    settings,
                    request,
                    staged=staged,
                    private=private,
                    fingerprints=fingerprints,
                    warnings=warnings,
                )
        finally:
            engine.dispose()


def _source(session: Session, item: VolumeIn) -> tuple[Book, BookVersion]:
    book, version = active_book_version_or_409(session, item.book_id)
    if version.id != item.book_version_id:
        raise ApiError(ErrorCode.VERSION_CONFLICT, "原文版本已变化，请重新选择这本书")
    if session.scalar(
        select(Job.id)
        .where(
            Job.book_id == book.id,
            Job.state.in_((JobState.QUEUED, JobState.RUNNING, JobState.PAUSING)),
        )
        .limit(1)
    ):
        raise ApiError(ErrorCode.RESOURCE_CONFLICT, "仍有任务在运行或排队，请等待任务结束后再合卷")
    return book, version


def _already_merged(session: Session, key: str, digest: str) -> MergeResult | None:
    job = session.scalar(select(Job).where(Job.idempotency_key == key))
    if job is None:
        return None
    if job.request_digest != digest:
        raise ApiError(ErrorCode.IDEMPOTENCY_CONFLICT, "合卷内容已改变，请重新提交")
    result = MergeResult.model_validate(json.loads(job.progress_json)["merge"])
    result.reused = True
    return result


def _images(
    settings: Settings,
    volume: Volume,
    output: zipfile.ZipFile,
    target: MergeTarget,
) -> None:
    resources, version = target.resources, target.version
    images = list(
        volume.source.scalars(
            select(Resource)
            .where(
                Resource.book_version_id == volume.version.id,
                Resource.media_type.like("image/%"),
            )
            .order_by(Resource.resource_id)
        )
    )
    if not images:
        return
    with resource_archive(settings, volume.book, volume.version) as archive:
        for image in images:
            data = registered_bytes(archive, image)
            if hashlib.sha256(data).hexdigest() != image.sha256:
                raise ApiError.validation("插图内容已变化，请检查原书文件")
            key = (image.sha256, image.media_type)
            if key not in resources:
                alias = f"r{len(resources) + 1:05d}"
                path = f"images/{alias}{Path(image.relative_path).suffix}"
                output.writestr(path, data)
                resources[key] = Resource(
                    book_version_id=version.id,
                    resource_id=alias,
                    media_type=image.media_type,
                    relative_path=path,
                    sha256=image.sha256,
                )
            volume.images[image.resource_id] = resources[key].resource_id
    if not version.cover_resource_id:
        version.cover_resource_id = volume.images.get(volume.version.cover_resource_id)


def _prepare(
    session: Session,
    settings: Settings,
    request: MergeBooksIn,
    target: MergeTarget,
    staged: Session | None,
    private: Settings | None,
) -> None:
    """Stage and hash files before reserving the library writer."""
    book, version = target.book, target.version
    source = book_source_path(settings, book.id, ".zip")
    canonical = version_canonical_path(settings, book.id, version.id)
    canonical.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    length = 0
    with (
        zipfile.ZipFile(source, "x", compression=zipfile.ZIP_DEFLATED) as archive,
        canonical.open("xb") as handle,
    ):
        for i, item in enumerate(request.volumes, 1):
            with _context(i):
                local = staged is not None and staged.get(Book, item.book_id) is not None
                original, config = (staged, private) if local else (session, settings)
                old, old_version = _source(original, item)
                text = load_canonical_text(config, old_version)
                data = text.encode()
                if (
                    len(text) != old_version.canonical_length_cp
                    or hashlib.sha256(data).hexdigest() != old_version.canonical_sha256
                ):
                    raise ApiError.validation("正文与导入时不一致，请检查原书文件")
                if i > 1:
                    handle.write(b"\n\n")
                    digest.update(b"\n\n")
                    length += 2
                cp = old.read_position_cp
                part = Volume(
                    original,
                    old,
                    old_version,
                    i,
                    item.title.strip() or old.title,
                    length,
                    sample_cp=cp,
                    sample=text[cp : cp + 120],
                )
                target.parts.append(part)
                _images(config, part, archive, target)
                handle.write(data)
                digest.update(data)
                length += len(text)
                target.result.warnings.extend(
                    f"第 {i} 卷：{warning}"
                    for warning in json.loads(old_version.warnings_json or "[]")
                )
        archive.writestr(
            "volumes.json",
            json.dumps(
                {
                    "title": book.title,
                    "request": str(request.request_id),
                    "volumes": [
                        {
                            "title": part.title,
                            "source": part.book.source_sha256,
                            "canonical": part.version.canonical_sha256,
                        }
                        for part in target.parts
                    ],
                },
                ensure_ascii=False,
            ),
        )
    with source.open("rb") as stream:
        book.source_sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
    version.source_path = to_relative(settings, source)
    version.canonical_path = to_relative(settings, canonical)
    version.canonical_sha256 = digest.hexdigest()
    version.canonical_length_cp = length


def _store(session: Session, target: MergeTarget, staged: Session | None) -> None:
    book, version, result = target.book, target.version, target.result
    session.add(book)
    session.flush()
    session.add(version)
    session.flush()
    session.add_all(target.resources.values())
    toc = []
    ordinals = count()
    for part in target.parts:
        with _context(part.number):
            if part.source is not staged:
                # Re-read progress, edits and job state under the same write lock as the snapshot.
                item = VolumeIn(book_id=part.book.id, book_version_id=part.version.id)
                part.book, part.version = _source(session, item)
                part.source = session
            if part.number > 1:
                session.add(
                    TextMapping(
                        book_version_id=version.id,
                        ordinal=next(ordinals),
                        synthetic=True,
                        canonical_start_cp=part.offset - 2,
                        canonical_end_cp=part.offset,
                        source_text_start_cp=0,
                        source_text_end_cp=0,
                    )
                )
            copy = VolumeCopy(part, session, version, result)
            copy.document(toc, ordinals)
            copy.bookmarks()
            copy.quotes()
            copy.characters()
            copy.scenes()
            copy.annotations()
    version.toc_json = json.dumps(toc, ensure_ascii=False)
    version.warnings_json = json.dumps(result.warnings, ensure_ascii=False)
    session.add(
        Job(
            id=result.job_id,
            kind=JobKind.IMPORT,
            book_id=book.id,
            book_version_id=version.id,
            state=JobState.COMPLETED,
            idempotency_key=target.key,
            request_digest=target.digest,
            range_json="{}",
            progress_json=json.dumps(
                {
                    "stage": "completed",
                    "chapters": result.chapter_count,
                    "merge": result.model_dump(),
                },
                ensure_ascii=False,
            ),
        )
    )
    session.flush()


def merge_books(
    factory,
    settings: Settings,
    request: MergeBooksIn,
    *,
    staged: Session | None = None,
    private: Settings | None = None,
    fingerprints: dict[str, str] | None = None,
    warnings: list[str] | None = None,
) -> MergeResult:
    title = request.title.strip()
    if not title:
        raise ApiError.validation("请填写合卷书名")
    if len({v.book_id for v in request.volumes}) != len(request.volumes):
        raise ApiError.validation("每本书只能添加一次，请移除重复的卷")
    key = f"volumes:{request.request_id}"
    inputs = (
        [v.model_dump() for v in request.volumes]
        if fingerprints is None
        else [
            [sha, fingerprints[sha], v.title]
            for sha, v in zip(fingerprints, request.volumes, strict=True)
        ]
    )
    digest = hashlib.sha256(json.dumps([title, inputs]).encode()).hexdigest()
    book = Book(
        id=new_id(),
        title=title,
        format=BookFormat.SET,
        active_version_id=new_id(),
        import_status=ImportStatus.COMPLETED,
        reading_mode=ReadingMode.REREAD,
    )
    version = BookVersion(
        id=book.active_version_id,
        book_id=book.id,
        encoding="utf-8",
        parser_version=VOLUME_PARSER,
        normalization_version="volumes-lf-1",
    )
    result = MergeResult(
        book_id=book.id,
        book_version_id=version.id,
        job_id=new_id(),
        volume_count=len(request.volumes),
        warnings=warnings or [],
    )
    target = MergeTarget(book, version, result, key, digest)
    # Only the DB commit publishes this UUID. Moving whole directories fails on
    # Windows when a file watcher holds a handle. Never touch an existing path.
    with _file_errors(), ExitStack() as rollback:
        with factory() as reader:
            if existing := _already_merged(reader, key, digest):
                return existing
            destination = book_dir(settings, book.id)
            destination.mkdir(parents=True, exist_ok=False)
            rollback.callback(shutil.rmtree, destination)
            _prepare(reader, settings, request, target, staged, private)
        with admission_transaction(factory) as session:
            if existing := _already_merged(session, key, digest):
                return existing
            _store(session, target, staged)
        rollback.pop_all()
    return result
