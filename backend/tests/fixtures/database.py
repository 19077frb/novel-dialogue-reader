"""Independent test databases cloned from a genuinely migrated, read-only template."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from sqlalchemy import event
from sqlalchemy.orm import Session, sessionmaker

from ndr.config import Settings
from ndr.storage.engine import create_db_engine, create_session_factory
from ndr.storage.migrate import run_migrations


def initialize_test_database(settings: Settings, template: Path) -> None:
    """Clone only a missing database; never replace another fixture's existing data."""
    if settings.database_path.resolve() == template.resolve():
        raise ValueError("The test database must not be the shared template")
    if settings.database_path.exists():
        run_migrations(settings)
        return
    settings.ensure_data_dir()
    with (
        closing(sqlite3.connect(template.resolve().as_uri() + "?mode=ro", uri=True)) as source,
        closing(sqlite3.connect(settings.database_path)) as destination,
    ):
        source.backup(destination)


@contextmanager
def session_scope(settings: Settings) -> Iterator[sessionmaker[Session]]:
    engine = create_db_engine(settings)
    try:
        yield create_session_factory(engine)
    finally:
        engine.dispose()


@contextmanager
def counted_queries(engine):
    statements = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", capture)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", capture)
