"""Real SQLite queue contention on an isolated, deliberately bounded pool."""

from concurrent.futures import ThreadPoolExecutor
from functools import partial
from threading import Event

import pytest
from sqlalchemy import create_engine, insert, select, text
from sqlalchemy.exc import OperationalError, TimeoutError
from tests.integration.test_write_queue import wait_until

from ndr.storage.engine import create_db_engine, create_session_factory
from ndr.storage.models import ResultCache
from ndr.storage.transactions import finish_local_write, sqlite_lock_error, transaction
from ndr.storage.write_queue import queue_for_engine, writer_job_scope, writer_progress


@pytest.fixture
def factory(migrated_settings, monkeypatch, request):
    monkeypatch.setattr(
        "ndr.storage.engine.create_engine",
        partial(create_engine, pool_size=getattr(request, "param", 1),
                max_overflow=0, pool_timeout=0.75),
    )
    engine = create_db_engine(migrated_settings)
    try:
        yield create_session_factory(engine)
        assert engine.pool.checkedout() == 0
    finally:
        engine.dispose()


@pytest.mark.parametrize("commit", [True, False])
def test_reader_can_finish_while_fifo_head_needs_its_connection(factory, commit):
    order = []

    def save(job_id):
        def action(session):
            order.append(job_id)
            return session.scalar(select(ResultCache.cache_key))

        return finish_local_write(factory, action, job_id=job_id)

    with ThreadPoolExecutor(max_workers=2) as workers, factory() as reader:
        assert reader.scalar(select(ResultCache.cache_key)) is None
        first = workers.submit(save, "first")
        wait_until(lambda: writer_progress("first"))
        second = workers.submit(save, "second")
        wait_until(lambda: writer_progress("second"))
        if commit:
            reader.add(ResultCache(cache_key="saved", schema_version="1", result_json="{}"))
            reader.commit()
        else:
            reader.execute(insert(ResultCache).values(cache_key="rollback", schema_version="1",
                                                      result_json="{}"))
            reader.rollback()
        assert first.result(timeout=5) == second.result(timeout=5) == ("saved" if commit else None)
    assert order == ["first", "second"]
    assert writer_progress("first") is writer_progress("second") is None


def test_read_only_root_does_not_make_next_write_look_connected(factory):
    reused, pool_full = Event(), Event()

    @writer_job_scope
    def reuse_session(*, job_id):
        with factory() as session:
            session.execute(text("SELECT 1"))
            session.rollback()
            reused.set()
            assert pool_full.wait(5)
            session.add(ResultCache(cache_key="fresh", schema_version="1", result_json="{}"))
            session.commit()

    with ThreadPoolExecutor(max_workers=1) as workers, factory() as reader:
        waiting = workers.submit(reuse_session, job_id="reused")
        assert reused.wait(5)
        reader.execute(text("SELECT 1"))
        pool_full.set()
        wait_until(lambda: writer_progress("reused"))
        reader.execute(text("BEGIN IMMEDIATE"))
        reader.commit()
        waiting.result(timeout=5)


def test_only_upgrade_from_the_blocked_pool_can_pass_head(factory, migrated_engine):
    other = create_session_factory(migrated_engine)
    queue = queue_for_engine(migrated_engine)
    order = []

    @writer_job_scope
    def upgrade(sessions, *, job_id):
        with sessions() as session:
            session.execute(text("SELECT 1"))
            session.execute(text("BEGIN IMMEDIATE"))
            order.append(job_id)
            session.commit()

    with ThreadPoolExecutor(max_workers=3) as workers:
        # Both readers must already be waiting when the head starts checkout.
        holder = queue.acquire()
        try:
            first = workers.submit(finish_local_write, factory, lambda _: order.append("head"),
                                   job_id="head")
            wait_until(lambda: writer_progress("head"))
            second = workers.submit(upgrade, other, job_id="other")
            wait_until(lambda: writer_progress("other"))
            third = workers.submit(upgrade, factory, job_id="same")
            wait_until(lambda: writer_progress("same"))
        finally:
            queue.release(holder)
        for future in (first, second, third):
            future.result(timeout=5)
    assert order == ["same", "head", "other"]


@pytest.mark.parametrize("factory", [2], indirect=True)
def test_waiting_writers_leave_pool_capacity_for_readers(factory):
    with ThreadPoolExecutor(max_workers=1) as workers:
        with transaction(factory) as writer:
            writer.execute(text("BEGIN IMMEDIATE"))
            next_writer = workers.submit(finish_local_write, factory, lambda _: 1, job_id="queued")
            wait_until(lambda: writer_progress("queued"))
            with factory() as reader:
                assert reader.scalar(text("SELECT 1")) == 1
            assert not next_writer.done()
        assert next_writer.result(timeout=5) == 1


def test_pool_timeout_clears_waiting_turn_and_keeps_original_error(factory):
    with ThreadPoolExecutor(max_workers=1) as workers, factory() as reader:
        reader.execute(text("SELECT 1"))
        waiting = workers.submit(finish_local_write, factory, lambda _: pytest.fail("replayed"),
                                 job_id="timeout")
        wait_until(lambda: writer_progress("timeout"))
        assert writer_progress("timeout")["stage"] == "write_queue_waiting"
        with pytest.raises(TimeoutError):
            waiting.result(timeout=5)
        assert writer_progress("timeout") is None
    assert finish_local_write(factory, lambda _: 42) == 42


def test_nested_session_fails_before_checkout_on_single_slot_pool(factory):
    with transaction(factory) as writer:
        writer.execute(text("SELECT 1"))
        with pytest.raises(OperationalError) as error, transaction(factory):
            pytest.fail("nested writer")
        assert sqlite_lock_error(error.value)
