"""Process-local FIFO writer turns; sessions stay on their calling thread.

Only root write transactions reserve a turn. Reads and provider calls do not.
Offline maintenance and other processes still require SQLite's own locking.
"""

from __future__ import annotations

import logging
import os
import sqlite3
import threading
import weakref
from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass
from functools import wraps
from pathlib import Path
from time import monotonic

from sqlalchemy import event
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session
from sqlalchemy.pool import Pool
from sqlalchemy.sql.elements import TextClause

from ..diagnostics import log_event

_job_context = ContextVar("writer_job", default=None)
_registry_guard = threading.Lock()
_queues = weakref.WeakValueDictionary()
_engine_queues = weakref.WeakKeyDictionary()
_progress_guard = threading.Lock()
_progress = {}
WRITE_QUEUE_TIMEOUT = 60.0


@dataclass(eq=False)
class WriterTurn:
    job_id: str | None
    thread_id: int
    queued_at: float
    acquired_at: float | None = None
    connected_pool: Pool | None = None


def _busy():
    error = sqlite3.OperationalError("数据库写入排队等待超时")
    error.sqlite_errorcode = sqlite3.SQLITE_BUSY
    error.sqlite_errorname = "SQLITE_BUSY"
    return OperationalError(None, None, error)


class WriteQueue:
    def __init__(self):
        self._condition = threading.Condition()
        self._waiting = deque()
        self._active = None
        self._checkout_pool = None

    def _eligible_turn(self):
        if self._checkout_pool is None:
            return self._waiting[0]
        # Only a reader holding a connection from this pool can unblock the head.
        return next((t for t in self._waiting if t.connected_pool is self._checkout_pool), None)

    def _connect_head(self, session, turn):
        # Borrow only at the head. Taking a writer turn first can deadlock with
        # readers upgrading to writers, but prefetching for all waiters starves reads.
        self._checkout_pool = session.get_bind().engine.pool
        if self._eligible_turn() is not None:
            self._condition.notify_all()
        self._condition.release()
        try:
            connection = session.connection()
        finally:
            self._condition.acquire()
            self._checkout_pool = None
        turn.connected_pool = connection.engine.pool

    def acquire(self, job_id=None, *, timeout=WRITE_QUEUE_TIMEOUT, session=None):
        turn = WriterTurn(job_id, threading.get_ident(), monotonic())
        deadline = turn.queued_at + timeout
        if session is not None:
            turn.connected_pool = session.info.get("ndr_connected_pool")
        with self._condition:
            # A second session on the same thread cannot wait for itself to commit.
            if ((self._active and self._active.thread_id == turn.thread_id)
                    or (self._waiting and self._waiting[0].thread_id == turn.thread_id)):
                log_event("write_queue_nested_session", level=logging.WARNING, job_id=job_id)
                raise _busy()
            self._waiting.append(turn)
            with _progress_guard:
                _progress[turn] = "write_queue_waiting"
            try:
                while True:
                    if self._active is None and self._eligible_turn() is turn:
                        if session is None or turn.connected_pool is not None:
                            break
                        # Checkout has its own timeout. Preserve the remaining
                        # queue budget if an upgrading reader is still writing.
                        started = monotonic()
                        self._connect_head(session, turn)
                        deadline += monotonic() - started
                        continue
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        log_event("write_queue_timeout", level=logging.WARNING, job_id=job_id,
                                  wait_ms=int(timeout * 1000), depth=len(self._waiting))
                        raise _busy()
                    self._condition.wait(remaining)
                self._waiting.remove(turn)
                self._active = turn
                turn.acquired_at = monotonic()
                with _progress_guard:
                    _progress[turn] = "write_queue_active"
                wait_ms = int((turn.acquired_at - turn.queued_at) * 1000)
                log_event("write_queue_acquired",
                          level=logging.INFO if wait_ms >= 100 else logging.DEBUG,
                          job_id=job_id, wait_ms=wait_ms, depth=len(self._waiting))
                return turn
            except BaseException:
                if self._active is turn:
                    self._active = None
                else:
                    self._waiting.remove(turn)
                with _progress_guard:
                    _progress.pop(turn, None)
                self._condition.notify_all()
                raise

    def release(self, turn):
        with self._condition:
            if self._active is not turn:
                return
            self._active = None
            with _progress_guard:
                _progress.pop(turn, None)
            hold_ms = int((monotonic() - turn.acquired_at) * 1000)
            log_event("write_queue_released",
                      level=logging.INFO if hold_ms >= 1000 else logging.DEBUG,
                      job_id=turn.job_id, hold_ms=hold_ms, depth=len(self._waiting))
            self._condition.notify_all()


def queue_for_engine(engine):
    if engine.dialect.name != "sqlite":
        return None
    with _registry_guard:
        if engine in _engine_queues:
            return _engine_queues[engine]
        database = engine.url.database
        # Separate in-memory engines are separate databases.
        key = (os.path.normcase(str(Path(database).resolve()))
               if database and database != ":memory:" else id(engine))
        queue = _queues.get(key)
        if queue is None:
            queue = WriteQueue()
            _queues[key] = queue
        _engine_queues[engine] = queue
        return queue


def reserve_write(session, *, job_id=None):
    if "ndr_writer_turn" in session.info:
        return
    bind = session.get_bind()
    queue = queue_for_engine(getattr(bind, "engine", bind))
    if queue is None:
        return
    turn = queue.acquire(job_id or _job_context.get(), session=session)
    try:
        session.info["ndr_writer_turn"] = (queue, turn)
        if not isinstance(session, QueuedSession) and not event.contains(
            session, "after_transaction_end", _release_root,
        ):
            event.listen(session, "after_transaction_end", _release_root)
    except BaseException:
        session.info.pop("ndr_writer_turn", None)
        queue.release(turn)
        raise


class QueuedSession(Session):
    """Catch ORM/Core writes outside explicit application write contexts."""


@event.listens_for(QueuedSession, "after_begin")
def _remember_pool(session, transaction, connection):
    # session.in_transaction() is also true after add() without a connection.
    session.info["ndr_connected_pool"] = connection.engine.pool


@event.listens_for(QueuedSession, "after_transaction_end")
def _release_root(session, transaction):
    if transaction.parent is None:
        session.info.pop("ndr_connected_pool", None)
        reserved = session.info.pop("ndr_writer_turn", None)
        if reserved:
            reserved[0].release(reserved[1])


@event.listens_for(QueuedSession, "before_flush")
def _reserve_flush(session, flush_context, instances):
    reserve_write(session)


@event.listens_for(QueuedSession, "do_orm_execute")
def _reserve_statement(execute_state):
    statement = execute_state.statement
    writing = bool(getattr(statement, "is_dml", False))
    if isinstance(statement, TextClause):
        sql = statement.text.lstrip().upper()
        writing = sql.startswith(("BEGIN IMMEDIATE", "BEGIN EXCLUSIVE", "INSERT ",
                                  "UPDATE ", "DELETE ", "REPLACE ", "CREATE ",
                                  "ALTER ", "DROP "))
    if writing:
        reserve_write(execute_state.session)


def writer_job_scope(function):
    @wraps(function)
    def scoped(*args, **kwargs):
        token = _job_context.set(kwargs.get("job_id") or _job_context.get())
        try:
            return function(*args, **kwargs)
        finally:
            _job_context.reset(token)
    return scoped


def writer_progress(job_id):
    with _progress_guard:
        stages = [stage for turn, stage in _progress.items() if turn.job_id == job_id]
    if not stages:
        return None
    stage = "write_queue_waiting" if "write_queue_waiting" in stages else "write_queue_active"
    return {"stage": stage, "message": "正在等待保存" if stage == "write_queue_waiting"
            else "正在保存任务数据"}
