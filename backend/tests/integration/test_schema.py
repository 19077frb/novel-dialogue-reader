"""迁移、表结构与约束验证。

覆盖：空库迁移、现有库升级、外键错误、版本冲突、字段序列化、迁移状态、
无明文密钥列，以及 UNKNOWN / 用户锁定 / 队列状态互相独立。
"""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, inspect, text
from sqlalchemy.exc import IntegrityError

from fixtures.database import session_scope
from ndr.config import Settings
from ndr.domain.enums import (
    AnnotationSource,
    AnnotationStatus,
    BookFormat,
    DatabaseState,
    ImportStatus,
    JobKind,
    JobPurpose,
    JobState,
    QuoteKind,
    ReviewQueueStatus,
    ReviewReason,
    ReviewTargetType,
    SceneStatus,
)
from ndr.storage.base import Base, utcnow
from ndr.storage.engine import (
    create_db_engine,
    create_session_factory,
    head_revision,
    migration_status,
)
from ndr.storage.migrate import build_alembic_config, run_migrations
from ndr.storage.models import (
    Annotation,
    Book,
    BookCharacter,
    Bookmark,
    BookVersion,
    Chapter,
    Job,
    Quote,
    ReviewItem,
    Scene,
    SpeakerGroup,
)
from ndr.storage.transactions import VersionConflict, apply_versioned_update, transaction


def test_empty_database_migrates_to_head(tmp_settings: Settings) -> None:
    run_migrations(tmp_settings)
    engine = create_db_engine(tmp_settings)
    try:
        status = migration_status(engine)
        assert status.state is DatabaseState.READY
        assert status.revision == head_revision()
        assert "review_items" in set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


def _insert_legacy_book(session, *, title, length, book_format=BookFormat.TXT, **version_fields):
    # ORM inserts include newer columns that don't exist in these historical schemas.
    book_id, version_id = str(uuid4()), str(uuid4())
    session.execute(Book.__table__.insert().values(
        id=book_id, title=title, format=book_format, source_sha256="a" * 64,
        import_status=ImportStatus.COMPLETED, read_position_cp=0,
    ))
    session.execute(BookVersion.__table__.insert().values(
        id=version_id, book_id=book_id, encoding="utf-8", parser_version="test",
        normalization_version="test", canonical_sha256="b" * 64, canonical_length_cp=length,
        warnings_json='["original"]', **version_fields,
    ))
    return book_id, version_id


def test_reading_chapter_migration_keeps_legacy_progress_and_indexes(tmp_settings):
    run_migrations(tmp_settings, revision="0026")
    engine = create_db_engine(tmp_settings)
    try:
        with transaction(create_session_factory(engine)) as session:
            book_id, version_id = _insert_legacy_book(session, title="旧进度", length=22)
            session.execute(text(
                "UPDATE books SET read_position_cp=13, read_position_version_id=:version"
            ), {"version": version_id})
            chapter_id = str(uuid4())
            session.add(Chapter(id=chapter_id, book_version_id=version_id, ordinal=0, title="章名",
                                start_cp=0, end_cp=22))
            session.flush()
            session.execute(Bookmark.__table__.insert().values(
                book_id=book_id, book_version_id=version_id, chapter_id=chapter_id,
                position_cp=13, excerpt="选段", note="旧书签",
            ))
        indexes = inspect(engine).get_indexes("books")
        run_migrations(tmp_settings)
        assert inspect(engine).get_indexes("books") == indexes
        with engine.begin() as connection:
            assert connection.execute(text(
                "SELECT id, read_position_cp, read_position_version_id, read_position_chapter_id"
                " FROM books"
            )).one() == (book_id, 13, version_id, None)
            assert connection.execute(text(
                "SELECT volume_number, note FROM bookmarks"
            )).one() == (None, "旧书签")
        command.downgrade(build_alembic_config(tmp_settings), "0026")
        assert "read_position_chapter_id" not in {
            column["name"] for column in inspect(engine).get_columns("books")
        }
        with engine.connect() as connection:
            assert "volume_number" not in {c["name"] for c in inspect(engine).get_columns("bookmarks")}
            assert connection.execute(text("SELECT note FROM bookmarks")).scalar() == "旧书签"
            assert connection.execute(text(
                "SELECT id, read_position_cp, read_position_version_id FROM books"
            )).one() == (book_id, 13, version_id)
    finally:
        engine.dispose()


def test_cover_migration_preserves_existing_version_and_adds_no_index(tmp_settings):
    run_migrations(tmp_settings, revision="0025")
    engine = create_db_engine(tmp_settings)
    factory = create_session_factory(engine)
    try:
        with transaction(factory) as session:
            _, version_id = _insert_legacy_book(
                session, title="封面迁移", length=100, book_format=BookFormat.EPUB, toc_json="[]",
            )
        indexes = inspect(engine).get_indexes("book_versions")
        run_migrations(tmp_settings)
        run_migrations(tmp_settings)
        columns = {column["name"]: column for column in inspect(engine).get_columns("book_versions")}
        assert columns["cover_resource_id"]["nullable"] is True
        assert inspect(engine).get_indexes("book_versions") == indexes
        with engine.begin() as connection:
            assert connection.execute(text(
                "SELECT canonical_sha256, warnings_json, toc_json, cover_resource_id"
                " FROM book_versions WHERE id=:id"
            ), {"id": version_id}).one() == ("b" * 64, '["original"]', "[]", None)
            connection.execute(text(
                "UPDATE book_versions SET cover_resource_id='r0002' WHERE id=:id"
            ), {"id": version_id})
        command.downgrade(build_alembic_config(tmp_settings), "0025")
        assert "cover_resource_id" not in {
            column["name"] for column in inspect(engine).get_columns("book_versions")
        }
        with engine.connect() as connection:
            assert connection.execute(text(
                "SELECT canonical_sha256, warnings_json, toc_json"
                " FROM book_versions WHERE id=:id"
            ), {"id": version_id}).one() == ("b" * 64, '["original"]', "[]")
        run_migrations(tmp_settings)
        with factory() as session:
            assert session.get(BookVersion, version_id).cover_resource_id is None
    finally:
        engine.dispose()


def test_call_archive_upgrade_and_downgrade_preserve_old_attempt(tmp_settings):
    run_migrations(tmp_settings, revision="0021")
    engine = create_db_engine(tmp_settings)
    try:
        with engine.begin() as connection:
            connection.execute(text(
                "INSERT INTO inference_runs (id, profile_snapshot_json, request_fingerprint,"
                " state, usage_json, created_at, updated_at) VALUES"
                " ('archive-old', '{}', :fp, 'SUCCEEDED', :usage, :now, :now)"
            ), {"fp": "a" * 64, "usage": '{"total_tokens":42}', "now": utcnow()})
        indexes = inspect(engine).get_indexes("inference_runs")
        run_migrations(tmp_settings)
        run_migrations(tmp_settings)
        with engine.connect() as connection:
            assert connection.execute(text(
                "SELECT request_fingerprint, state, usage_json, call_archive"
                " FROM inference_runs WHERE id='archive-old'"
            )).one() == ("a" * 64, "SUCCEEDED", '{"total_tokens":42}', None)
        assert inspect(engine).get_indexes("inference_runs") == indexes
        command.downgrade(build_alembic_config(tmp_settings), "0021")
        assert "call_archive" not in {c["name"] for c in inspect(engine).get_columns("inference_runs")}
        with engine.connect() as connection:
            assert connection.execute(text(
                "SELECT state, usage_json FROM inference_runs WHERE id='archive-old'"
            )).one() == ("SUCCEEDED", '{"total_tokens":42}')
        run_migrations(tmp_settings)
    finally:
        engine.dispose()


def test_identity_facts_migration_keeps_old_metadata_without_guessing_reveal_times(tmp_settings):
    run_migrations(tmp_settings, revision="0020")
    engine = create_db_engine(tmp_settings)
    factory = create_session_factory(engine)
    try:
        with transaction(factory) as session:
            _, version_id = _insert_legacy_book(
                session, title="事实迁移", length=100
            )
            session.execute(text(
                "INSERT INTO book_characters (id, book_version_id, canonical_name, aliases_json,"
                " description, source, user_confirmed, name_locked, confirmation_source,"
                " presentation_history_json, created_at, updated_at, version)"
                " VALUES ('old-facts', :version, '旧姓名', '[\"旧别名\"]', '旧说明', 'MODEL',"
                " 0, 0, 'model', '[]', :now, :now, 7)"
            ), {"version": version_id, "now": utcnow()})
        indexes = inspect(engine).get_indexes("book_characters")
        run_migrations(tmp_settings)
        run_migrations(tmp_settings)
        with transaction(factory) as session:
            person = session.get(BookCharacter, "old-facts")
            assert person.identity_facts_json == "[]"
            assert person.canonical_name == "旧姓名" and person.aliases_json == '["旧别名"]'
            assert person.description == "旧说明" and person.version == 7
            assert person.presentation_history_json == "[]" and not person.user_confirmed
        assert inspect(engine).get_indexes("book_characters") == indexes
        command.downgrade(build_alembic_config(tmp_settings), "0020")
        assert "identity_facts_json" not in {c["name"] for c in inspect(engine).get_columns("book_characters")}
        with engine.connect() as connection:
            assert connection.execute(text("SELECT canonical_name, version FROM book_characters WHERE id='old-facts'")).one() == ("旧姓名", 7)
        run_migrations(tmp_settings)
        with transaction(factory) as session:
            assert session.get(BookCharacter, "old-facts").identity_facts_json == "[]"
    finally:
        engine.dispose()


def test_confirmation_origin_migration_does_not_guess_old_human_confirmation(tmp_settings):
    run_migrations(tmp_settings, revision="0016")
    with session_scope(tmp_settings) as factory:
        with transaction(factory) as session:
            _, version_id = _insert_legacy_book(
                session, title="迁移测试", length=0
            )
            for key, confirmed, locked, temp_key in [
                ("legacy", True, False, None), ("manual", True, True, None),
                ("model", False, False, None),
                ("imported", True, False, "imported-annotation:sample"),
            ]:
                session.execute(text(
                    "INSERT INTO book_characters (id, book_version_id, canonical_name, aliases_json,"
                    " source, user_confirmed, name_locked, temp_key, created_at, updated_at, version)"
                    " VALUES (:id, :version_id, :name, '[]', 'USER', :confirmed, :locked,"
                    " :temp_key, :now, :now, 1)"
                ), {"id": key, "version_id": version_id, "name": key, "confirmed": confirmed,
                    "locked": locked, "temp_key": temp_key, "now": utcnow()})
        run_migrations(tmp_settings)
        with transaction(factory) as session:
            for key in ("legacy", "manual", "model", "imported"):
                character = session.get(BookCharacter, key)
                assert character.confirmation_source == key
                assert character.user_confirmed is (key != "model")
                assert character.canonical_name == key and character.version == 1


def test_all_foreign_keys_have_leading_indexes(migrated_settings: Settings) -> None:
    """SQLite checks every referencing table for each deleted parent row."""
    engine = create_db_engine(migrated_settings)
    try:
        inspector = inspect(engine)
        for table in inspector.get_table_names():
            indexes = inspector.get_indexes(table) + inspector.get_unique_constraints(table)
            indexes.append({"column_names": inspector.get_pk_constraint(table)["constrained_columns"]})
            for fk in inspector.get_foreign_keys(table):
                columns = fk["constrained_columns"]
                assert any(index["column_names"][:len(columns)] == columns for index in indexes), (
                    table, columns,
                )
    finally:
        engine.dispose()


def test_cli_migration_creates_missing_data_directory(tmp_path, monkeypatch) -> None:
    data_dir = tmp_path / "first-run" / "data"
    monkeypatch.setenv("NDR_DATA_DIR", str(data_dir))

    settings = Settings()
    assert not data_dir.exists()

    command.upgrade(Config(str(settings.alembic_ini_path)), "head")

    assert settings.database_path.is_file()


def test_migrations_are_repeatable(tmp_settings: Settings) -> None:
    run_migrations(tmp_settings)
    run_migrations(tmp_settings)  # 重复运行必须安全
    engine = create_db_engine(tmp_settings)
    try:
        assert migration_status(engine).state is DatabaseState.READY
    finally:
        engine.dispose()


def test_database_without_alembic_version_is_not_initialized(engine: Engine) -> None:
    status = migration_status(engine)
    assert status.state is DatabaseState.NOT_INITIALIZED
    assert status.head_revision == head_revision()


def test_models_and_database_do_not_drift(migrated_engine: Engine) -> None:
    inspector = inspect(migrated_engine)
    tables = set(inspector.get_table_names())
    for name, table in Base.metadata.tables.items():
        assert name in tables, f"迁移缺少表 {name}"
        db_columns = {column["name"] for column in inspector.get_columns(name)}
        model_columns = {column.name for column in table.columns}
        assert db_columns == model_columns, f"{name} 列与模型不一致"


def test_existing_database_upgrades_without_data_loss(tmp_settings: Settings) -> None:
    run_migrations(tmp_settings, revision="0001")

    engine = create_db_engine(tmp_settings)
    factory = create_session_factory(engine)
    try:
        tables_before = set(inspect(engine).get_table_names())
        assert "review_items" not in tables_before

        with transaction(factory) as session:
            # 注意：这里必须只写 0001 时代存在的列。ORM/Core 的表定义会带上后续迁移新增的列
            # （例如 reading_mode），因此用原生 SQL 明确列出旧列——这正是本用例要覆盖的升级场景。
            now = utcnow().strftime("%Y-%m-%d %H:%M:%S.%f")
            book_id = "00000000-0000-4000-8000-000000000001"
            session.execute(
                text(
                    "INSERT INTO books (id, title, format, source_sha256, import_status,"
                    " read_position_cp, created_at, updated_at, version)"
                    " VALUES (:id, :title, :format, :sha, :status, :cp, :created, :updated, :version)"
                ),
                {
                    "id": book_id,
                    "title": "迁移前的书",
                    "format": "TXT",
                    "sha": "a" * 64,
                    "status": "PENDING",
                    "cp": 0,
                    "created": now,
                    "updated": now,
                    "version": 1,
                },
            )

        run_migrations(tmp_settings)

        with transaction(factory) as session:
            stored = session.get(Book, book_id)
            assert stored is not None
            assert stored.title == "迁移前的书"
        assert "review_items" in set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


def test_processing_state_is_backfilled_once_when_upgrading_from_0009(
    tmp_settings: Settings,
) -> None:
    run_migrations(tmp_settings, revision="0009")
    with session_scope(tmp_settings) as factory:
        with transaction(factory) as session:
            book_id, version_id = _insert_legacy_book(
                session, title="旧任务", length=10
            )
            # Insert with the historical shape: today's ORM also contains
            # columns that correctly do not exist before the later migration.
            chapter_id = str(uuid4())
            session.execute(Chapter.__table__.insert().values(
                id=chapter_id,
                book_version_id=version_id,
                ordinal=0,
                title="第一章",
                start_cp=0,
                end_cp=10,
                dialogue_processed=False,
            ))
            session.add(Job(
                kind=JobKind.INFERENCE,
                purpose=JobPurpose.PROCESS,
                book_id=book_id,
                book_version_id=version_id,
                range_json=f'{{"chapter_id":"{chapter_id}","selected_window_ids":null}}',
                state=JobState.COMPLETED,
                budget_json="{}",
            ))

        run_migrations(tmp_settings)
        with transaction(factory) as session:
            assert session.get(Chapter, chapter_id).dialogue_processed is True
            assert session.get(Chapter, chapter_id).processing_status_override is None


def test_foreign_keys_are_enabled(migrated_engine: Engine) -> None:
    with migrated_engine.connect() as connection:
        assert connection.execute(text("PRAGMA foreign_keys")).scalar() == 1


def test_foreign_key_violation_is_rejected(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with pytest.raises(IntegrityError), transaction(factory) as session:
        session.add(
            BookVersion(
                book_id="missing-book",
                encoding="utf-8",
                parser_version="p1",
                normalization_version="n1",
                canonical_sha256="b" * 64,
                canonical_length_cp=10,
            )
        )


def test_version_conflict_reports_expected_and_current(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        book = Book(title="初版", format=BookFormat.TXT, source_sha256="c" * 64)
        session.add(book)
        session.flush()
        book_id = book.id
        assert apply_versioned_update(
            session, book, expected_version=1, changes={"title": "第二版"}
        ) == 2

    with transaction(factory) as session:
        book = session.get(Book, book_id)
        assert book is not None
        assert book.version == 2
        with pytest.raises(VersionConflict) as excinfo:
            apply_versioned_update(session, book, expected_version=1, changes={"title": "过期写入"})
        assert excinfo.value.details == {
            "entity": "Book",
            "target_id": book_id,
            "expected_version": 1,
            "current_version": 2,
        }


def test_timestamps_roundtrip_as_utc(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    before = utcnow()
    with transaction(factory) as session:
        book = Book(title="时间", format=BookFormat.EPUB, source_sha256="d" * 64)
        session.add(book)
        session.flush()
        book_id = book.id

    with transaction(factory) as session:
        stored = session.get(Book, book_id)
        assert stored is not None
        created = stored.created_at
        assert created.tzinfo is not None
        assert created.utcoffset() == UTC.utcoffset(None)
        assert before <= created <= datetime.now(tz=UTC)


def test_enum_columns_store_contract_strings(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        session.add(Book(title="枚举", format=BookFormat.TXT, source_sha256="e" * 64))

    with migrated_engine.connect() as connection:
        raw_format = connection.execute(text("SELECT format FROM books")).scalar()
        raw_status = connection.execute(text("SELECT import_status FROM books")).scalar()
    assert raw_format == "TXT"
    assert raw_status == ImportStatus.PENDING.value


def test_json_and_version_defaults(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        book = Book(title="默认值", format=BookFormat.TXT, source_sha256="f" * 64)
        session.add(book)
        session.flush()
        version = BookVersion(
            book_id=book.id,
            encoding="utf-8",
            parser_version="p1",
            normalization_version="n1",
            canonical_sha256="1" * 64,
            canonical_length_cp=3,
        )
        session.add(version)
        session.flush()
        assert book.version == 1
        assert book.read_position_cp == 0
        assert book.import_status is ImportStatus.PENDING
        assert version.warnings_json == "[]"


def test_model_profiles_has_no_plaintext_secret_column(migrated_engine: Engine) -> None:
    columns = {column["name"].lower() for column in inspect(migrated_engine).get_columns("model_profiles")}
    forbidden = ("key", "secret", "token", "password", "credential_value", "authorization")
    offenders = {name for name in columns if any(word in name for word in forbidden)}
    assert offenders == set(), f"model_profiles 出现疑似明文凭据列：{offenders}"


def _seed_dialogue_rows(session, book_id: str) -> dict[str, str]:
    """建立一条最小的 书籍→版本→章节→引语→场景 链，供约束测试使用。"""

    version = BookVersion(
        book_id=book_id,
        encoding="utf-8",
        parser_version="p1",
        normalization_version="n1",
        canonical_sha256="2" * 64,
        canonical_length_cp=100,
    )
    session.add(version)
    session.flush()
    quote = Quote(
        book_version_id=version.id,
        start_cp=0,
        end_cp=6,
        delimiter="「」",
        scanner_version="s1",
    )
    session.add(quote)
    session.flush()
    scene = Scene(book_version_id=version.id, start_cp=0, status=SceneStatus.OPEN)
    session.add(scene)
    session.flush()
    group = SpeakerGroup(scene_id=scene.id, first_quote_id=quote.id, display_label="S1")
    session.add(group)
    session.flush()
    return {"version_id": version.id, "quote_id": quote.id, "scene_id": scene.id, "group_id": group.id}


def test_quote_positions_are_unique_per_scanner(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        book = Book(title="引语唯一", format=BookFormat.TXT, source_sha256="3" * 64)
        session.add(book)
        session.flush()
        ids = _seed_dialogue_rows(session, book.id)

    with pytest.raises(IntegrityError), transaction(factory) as session:
        session.add(
            Quote(
                book_version_id=ids["version_id"],
                start_cp=0,
                end_cp=6,
                delimiter="「」",
                scanner_version="s1",
            )
        )


def test_unknown_lock_stale_and_queue_status_are_independent(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        book = Book(title="独立状态", format=BookFormat.TXT, source_sha256="4" * 64)
        session.add(book)
        session.flush()
        ids = _seed_dialogue_rows(session, book.id)
        annotation = Annotation(
            quote_id=ids["quote_id"],
            scene_id=ids["scene_id"],
            kind=QuoteKind.UNKNOWN,
            status=AnnotationStatus.UNKNOWN,
            source=AnnotationSource.USER,
            user_locked=True,
            stale=True,
        )
        session.add(annotation)
        session.flush()
        review_item = ReviewItem(
            target_type=ReviewTargetType.QUOTE,
            quote_id=ids["quote_id"],
            reason=ReviewReason.USER_FLAGGED,
            queue_status=ReviewQueueStatus.DEFERRED,
        )
        session.add(review_item)
        session.flush()
        annotation_id = annotation.id
        review_id = review_item.id

    with transaction(factory) as session:
        annotation = session.get(Annotation, annotation_id)
        review_item = session.get(ReviewItem, review_id)
        assert annotation is not None
        # UNKNOWN、用户锁定、过期三者能同时成立，互不覆盖。
        assert annotation.status is AnnotationStatus.UNKNOWN
        assert annotation.user_locked is True
        assert annotation.stale is True
        assert annotation.speaker_id is None
        # 队列状态只影响处理队列，不改变标注状态。
        assert review_item is not None
        assert review_item.queue_status is ReviewQueueStatus.DEFERRED
        assert annotation.status is AnnotationStatus.UNKNOWN


def test_review_item_requires_exactly_one_target(migrated_engine: Engine) -> None:
    factory = create_session_factory(migrated_engine)
    with transaction(factory) as session:
        book = Book(title="目标唯一", format=BookFormat.TXT, source_sha256="5" * 64)
        session.add(book)
        session.flush()
        ids = _seed_dialogue_rows(session, book.id)

    with pytest.raises(IntegrityError), transaction(factory) as session:
        session.add(
            ReviewItem(
                target_type=ReviewTargetType.QUOTE,
                reason=ReviewReason.LOW_CONFIDENCE,
                queue_status=ReviewQueueStatus.PENDING,
            )
        )

    with pytest.raises(IntegrityError), transaction(factory) as session:
        session.add(
            ReviewItem(
                target_type=ReviewTargetType.QUOTE,
                quote_id=ids["quote_id"],
                gap_id=ids["quote_id"],  # 同时给出两种目标
                reason=ReviewReason.LOW_CONFIDENCE,
                queue_status=ReviewQueueStatus.PENDING,
            )
        )


def test_job_state_values_cover_recovery_cases() -> None:
    assert {state.value for state in JobState} == {
        "QUEUED",
        "RUNNING",
        "PAUSING",
        "PAUSED",
        "PARTIAL",
        "COMPLETED",
        "FAILED",
        "BUDGET_EXHAUSTED",
        "NEEDS_RECONCILIATION",
    }
