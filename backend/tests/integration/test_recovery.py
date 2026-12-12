"""集成测试：进程重启恢复、未知结果、预算到顶、限流退避与缺凭据。

三条门槛都在这里被验证：

1. 任务失败/中断不会让原文不可读；
2. 未知付费结果**不自动重发**（只有显式 reconcile 才会回到队列）；
3. 每种非完成状态都有可理解的恢复动作（`GET /api/jobs/{id}/recovery`）。
"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from fixtures.api import import_sample
from fixtures.database import session_scope
from ndr.config import Settings
from ndr.domain.enums import InferenceRunState, JobState
from ndr.jobs.scheduler import ensure_windows, run_job
from ndr.recovery.service import recover_on_startup
from ndr.storage.models import InferenceRun, Job, JobWindow
from ndr.storage.transactions import transaction


@pytest.fixture()
def factory(migrated_settings: Settings):
    """隔离数据库上的 session factory（测试结束后释放引擎）。"""

    with session_scope(migrated_settings) as sessions:
        yield sessions


def _create_profile(
    client: TestClient,
    *,
    name: str,
    credential_mode: str = "none",
    protocol: str = "fake-provider",
    model: str = "fake-model",
) -> str:
    response = client.post(
        "/api/model-profiles",
        json={
            "name": name,
            "protocol": protocol,
            "base_url": "http://127.0.0.1:1",
            "model": model,
            "credential_mode": credential_mode,
        },
    )
    assert response.status_code in {200, 201}, response.text
    return response.json()["data"]["id"]


def _create_job(
    client: TestClient,
    *,
    book_id: str,
    profile_id: str | None,
    key: str,
    budget: dict | None = None,
    start_cp: int = 0,
    end_cp: int | None = None,
) -> dict:
    payload: dict = {
        "book_id": book_id,
        "mode": "process",
        "range": {"start_cp": start_cp} | ({"end_cp": end_cp} if end_cp is not None else {}),
        "idempotency_key": key,
        "run_now": False,
        "budget": budget or {"max_input_tokens": 200_000},
    }
    if profile_id:
        payload["profile_id"] = profile_id
    response = client.post("/api/jobs", json=payload)
    assert response.status_code == 202, response.text
    return response.json()["data"]


def _crash_after_dispatch(settings: Settings, job_id: str) -> str:
    """模拟「请求已发出、结果还没落库时进程被杀」：留下 RUNNING 任务 + DISPATCHED 尝试。"""

    from ndr.storage.models import BookVersion

    with session_scope(settings) as factory, transaction(factory) as session:
        job = session.get(Job, job_id)
        assert job is not None
        version = session.get(BookVersion, job.book_version_id)
        assert version is not None
        ensure_windows(session, settings, job, version)
        window = (
            session.execute(
                select(JobWindow)
                .where(JobWindow.job_id == job_id)
                .order_by(JobWindow.window_id)
            )
            .scalars()
            .first()
        )
        assert window is not None
        window.state = JobState.QUEUED
        run = InferenceRun(
            job_id=job_id,
            window_id=window.window_id,
            profile_snapshot_json=job.profile_snapshot_json,
            request_fingerprint=window.dependency_hash,
            state=InferenceRunState.DISPATCHED,
        )
        session.add(run)
        job.state = JobState.RUNNING
        session.flush()
        run_id = run.id
    return run_id


def _crash_between_windows(settings: Settings, job_id: str, *, completed: int = 1) -> None:
    """模拟「窗口之间进程被杀」：任务 RUNNING、前面的窗口已完成、没有未落库的尝试。"""

    from ndr.storage.models import BookVersion

    with session_scope(settings) as factory, transaction(factory) as session:
        job = session.get(Job, job_id)
        assert job is not None
        version = session.get(BookVersion, job.book_version_id)
        assert version is not None
        ensure_windows(session, settings, job, version)
        windows = list(
            session.execute(
                select(JobWindow)
                .where(JobWindow.job_id == job_id)
                .order_by(JobWindow.window_id)
            ).scalars()
        )
        for window in windows[:completed]:
            window.state = JobState.COMPLETED
            session.add(
                InferenceRun(
                    job_id=job_id,
                    window_id=window.window_id,
                    profile_snapshot_json=job.profile_snapshot_json,
                    request_fingerprint=window.dependency_hash,
                    state=InferenceRunState.SUCCEEDED,
                    usage_json=json.dumps(
                        {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
                    ),
                    elapsed_ms=5,
                )
            )
        job.state = JobState.RUNNING
        session.flush()


def _job_row(settings: Settings, job_id: str) -> dict:
    with session_scope(settings) as factory, transaction(factory) as session:
        job = session.get(Job, job_id)
        assert job is not None
        windows = list(
            session.execute(select(JobWindow).where(JobWindow.job_id == job_id)).scalars()
        )
        runs = list(
            session.execute(
                select(InferenceRun)
                .where(InferenceRun.job_id == job_id)
                .order_by(InferenceRun.created_at, InferenceRun.id)
            ).scalars()
        )
        return {
            "state": job.state.value,
            "last_error": job.last_error,
            "progress": json.loads(job.progress_json) if job.progress_json else {},
            "windows": {row.window_id: row.state.value for row in windows},
            "runs": [
                {
                    "state": run.state.value,
                    "usage": run.usage_json,
                    "error_code": run.error_code,
                }
                for run in runs
            ],
        }


def _content_readable(client: TestClient, book_id: str) -> bool:
    response = client.get(f"/api/books/{book_id}/content", params={"limit": 20})
    return response.status_code == 200 and bool(response.json()["data"]["nodes"])

def test_restart_marks_unknown_then_requires_explicit_retry(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """重启后未知结果不自动重发；显式 reconcile 才能回到队列。"""

    app_settings = fake_provider_client.app.state.settings
    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(fake_provider_client, name="恢复提供方")
    job = _create_job(
        fake_provider_client, book_id=book_id, profile_id=profile_id, key="k-restart"
    )
    run_id = _crash_after_dispatch(app_settings, job["id"])

    # 启动时旧进程已退出，即使租约未过期，也不能继续显示正在执行。
    summary = recover_on_startup(factory, lease_seconds=3600)
    state = _job_row(app_settings, job["id"])
    assert job["id"] in summary.interrupted_jobs
    with factory() as session:
        assert session.get(InferenceRun, run_id).state is InferenceRunState.UNKNOWN_OUTCOME
    state = _job_row(app_settings, job["id"])
    assert state["state"] == "NEEDS_RECONCILIATION"
    assert state["runs"][0]["state"] == "UNKNOWN_OUTCOME"
    assert state["runs"][0]["usage"] is None  # 未知用量不写 0

    # 恢复动作可解释：保留未知（免费）或确认重发（付费）
    recovery = fake_provider_client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    actions = {item["action"]: item for item in recovery["actions"]}
    assert actions["reconcile_keep"]["paid"] is False
    assert actions["reconcile_retry"]["paid"] is True
    assert recovery["unknown_runs"] >= 1

    # 原文始终可读（任务失败不影响阅读）
    assert _content_readable(fake_provider_client, book_id)

    # 不自动重发：直接再跑一次任务，不会发出任何新调用
    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        credentials=fake_provider_client.app.state.credentials,
    )
    assert outcome.state is JobState.NEEDS_RECONCILIATION
    assert len(_job_row(app_settings, job["id"])["runs"]) == 1

    # 显式重发直接启动后台任务；不再需要第二次点击立即执行。
    reconciled = fake_provider_client.post(
        f"/api/jobs/{job['id']}/reconcile", json={"action": "retry"}
    )
    assert reconciled.status_code == 200, reconciled.text
    assert _job_row(app_settings, job["id"])["state"] == "COMPLETED"
    runs_after_retry = len(_job_row(app_settings, job["id"])["runs"])
    repeated = fake_provider_client.post(
        f"/api/jobs/{job['id']}/reconcile", json={"action": "retry"}
    )
    assert repeated.status_code == 409
    assert len(_job_row(app_settings, job["id"])["runs"]) == runs_after_retry

    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        credentials=fake_provider_client.app.state.credentials,
    )
    assert outcome.state is JobState.COMPLETED, outcome.as_dict()
    assert _content_readable(fake_provider_client, book_id)


def test_startup_keeps_completed_windows_and_labels_interrupted_work(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """RUNNING → PARTIAL、PAUSING → PAUSED；已完成窗口保持有效。"""

    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(fake_provider_client, name="中断提供方")
    app_settings = fake_provider_client.app.state.settings
    job = _create_job(
        fake_provider_client, book_id=book_id, profile_id=profile_id, key="k-interrupted"
    )
    _crash_between_windows(app_settings, job["id"], completed=1)

    summary = recover_on_startup(factory, lease_seconds=0)
    assert job["id"] in summary.interrupted_jobs
    state = _job_row(app_settings, job["id"])
    assert state["state"] == "PARTIAL"
    assert "进程重启" in (state["last_error"] or "")
    assert JobState.COMPLETED.value in state["windows"].values()  # 已完成窗口保留

    recovery = fake_provider_client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    actions = {item["action"] for item in recovery["actions"]}
    assert "resume" in actions
    assert recovery["windows_done"] >= 1


def test_budget_exhausted_points_at_explicit_recompute(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """预算到顶不发调用；恢复动作是「用新预算重新处理」（默认不自动付费重算）。"""

    app_settings = fake_provider_client.app.state.settings
    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(fake_provider_client, name="预算提供方")
    job = _create_job(
        fake_provider_client,
        book_id=book_id,
        profile_id=profile_id,
        key="k-budget",
        budget={"max_input_tokens": 1, "max_rechecks": 0},
    )

    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        credentials=fake_provider_client.app.state.credentials,
    )
    assert outcome.state is JobState.BUDGET_EXHAUSTED
    state = _job_row(app_settings, job["id"])
    assert state["runs"] == []  # 到顶后不再发调用

    recovery = fake_provider_client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    assert recovery["state"] == "BUDGET_EXHAUSTED"
    actions = {item["action"]: item for item in recovery["actions"]}
    assert "new_job" in actions
    assert actions["new_job"]["paid"] is True
    assert "预算" in recovery["summary"]

    # 用更大的预算重新建任务（显式入口）→ 能完整跑完
    retried = _create_job(
        fake_provider_client,
        book_id=book_id,
        profile_id=profile_id,
        key="k-budget-2",
        budget={"max_input_tokens": 200_000},
    )
    outcome = run_job(
        factory,
        app_settings,
        job_id=retried["id"],
        credentials=fake_provider_client.app.state.credentials,
    )
    assert outcome.state is JobState.COMPLETED
    assert _content_readable(fake_provider_client, book_id)


def test_rate_limit_retries_are_bounded(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """限流按有上限的退避重试：成功则继续；用尽上限则停下并给出恢复动作。"""

    from ndr.llm.adapters.fake import FakeProviderAdapter

    app_settings = fake_provider_client.app.state.settings
    app_settings.rate_limit_backoff_base_seconds = 0  # 测试不真等
    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(fake_provider_client, name="限流提供方")

    job = _create_job(
        fake_provider_client, book_id=book_id, profile_id=profile_id, key="k-rate-limit"
    )
    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        adapter_factory=lambda *_: FakeProviderAdapter(
            labeling_mode="deterministic", script_mode="rate_limited_once"
        ),
    )
    assert outcome.state is JobState.COMPLETED, outcome.as_dict()
    state = _job_row(app_settings, job["id"])
    assert [run["state"] for run in state["runs"]] == ["FAILED", "SUCCEEDED"]
    assert state["runs"][0]["error_code"] == "RATE_LIMITED"

    # 上限设为 0：不重试，任务失败但给出可理解的恢复动作
    # （换一个模型名 → 缓存键不同，确保真的会调用适配器）
    app_settings.rate_limit_max_retries = 0
    strict_profile = _create_profile(
        fake_provider_client, name="限流提供方（不重试）"
    )
    fake_provider_client.patch(
        f"/api/model-profiles/{strict_profile}", json={"model": "fake-model-strict"}
    )
    strict = _create_job(
        fake_provider_client,
        book_id=book_id,
        profile_id=strict_profile,
        key="k-rate-limit-2",
    )
    outcome = run_job(
        factory,
        app_settings,
        job_id=strict["id"],
        adapter_factory=lambda *_: FakeProviderAdapter(
            labeling_mode="deterministic", script_mode="rate_limited_once"
        ),
    )
    assert outcome.state is JobState.FAILED
    recovery = fake_provider_client.get(f"/api/jobs/{strict['id']}/recovery").json()["data"]
    actions = {item["action"]: item for item in recovery["actions"]}
    assert "run" not in actions and actions["new_job"]["paid"] is True
    assert _content_readable(fake_provider_client, book_id)


def test_provider_timeout_is_unknown_outcome_not_auto_resent(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """超时 = 结果未知：不自动重发，记录未知用量并提供「保留未知 / 确认重发」。"""

    from ndr.llm.adapters.fake import FakeProviderAdapter

    app_settings = fake_provider_client.app.state.settings
    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(fake_provider_client, name="超时提供方")
    job = _create_job(
        fake_provider_client, book_id=book_id, profile_id=profile_id, key="k-timeout"
    )

    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        adapter_factory=lambda *_: FakeProviderAdapter(script_mode="timeout_once"),
    )
    assert outcome.state is JobState.NEEDS_RECONCILIATION
    state = _job_row(app_settings, job["id"])
    assert state["runs"][-1]["state"] == "UNKNOWN_OUTCOME"
    assert state["runs"][-1]["usage"] is None  # 未知用量不写 0

    recovery = fake_provider_client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    actions = {item["action"]: item for item in recovery["actions"]}
    assert set(actions) == {"reconcile_keep", "reconcile_retry"}
    assert recovery["unknown_runs"] >= 1
    assert "不会" in recovery["summary"]

    kept = fake_provider_client.post(
        f"/api/jobs/{job['id']}/reconcile", json={"action": "keep_unknown"}
    )
    assert kept.status_code == 200, kept.text
    assert _job_row(app_settings, job["id"])["state"] == "PARTIAL"
    assert len(_job_row(app_settings, job["id"])["runs"]) == 1
    assert fake_provider_client.post(
        f"/api/jobs/{job['id']}/reconcile", json={"action": "retry"}
    ).status_code == 409


def test_missing_credential_is_explainable_and_recoverable(
    fake_provider_client: TestClient, migrated_settings: Settings, factory
) -> None:
    """缺 Key：任务落到可解释的失败状态（不是卡在 RUNNING），并提示先去补密钥。"""

    app_settings = fake_provider_client.app.state.settings
    data = import_sample(fake_provider_client)
    book_id = data["book_id"]
    profile_id = _create_profile(
        fake_provider_client,
        name="缺 Key 提供方",
        credential_mode="session",
        protocol="chat-completions-compatible",
    )
    job = _create_job(
        fake_provider_client, book_id=book_id, profile_id=profile_id, key="k-no-key"
    )

    outcome = run_job(
        factory,
        app_settings,
        job_id=job["id"],
        credentials=fake_provider_client.app.state.credentials,
    )
    assert outcome.state is JobState.FAILED
    state = _job_row(app_settings, job["id"])
    assert "PROVIDER_AUTH_FAILED" in (state["last_error"] or "")
    assert state["runs"] == []  # 没有发起任何调用

    recovery = fake_provider_client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    actions = {item["action"]: item for item in recovery["actions"]}
    assert recovery["requires_credential"] is True
    assert "open_settings" in actions
    assert actions["open_settings"]["paid"] is False
    assert "run" not in actions
    assert _content_readable(fake_provider_client, book_id)


class SimulatedExit(BaseException):
    """Bypass the worker exception handler, leaving only already committed writes."""


def test_pause_during_backoff_prevents_next_attempt(fake_provider_client, factory, monkeypatch):
    from ndr.jobs import scheduler
    from ndr.llm.adapters.fake import FakeProviderAdapter

    client = fake_provider_client
    job = _create_job(client, book_id=import_sample(client)["book_id"],
                      profile_id=_create_profile(client, name="退避时暂停"), key="pause-backoff")
    adapter = FakeProviderAdapter(script_mode="rate_limited_once")

    def pause(*_):
        response = client.post(f"/api/jobs/{job['id']}/pause")
        assert response.json()["data"]["state"] == "PAUSING"
        return 0

    monkeypatch.setattr(scheduler, "backoff_seconds", pause)
    outcome = run_job(factory, client.app.state.settings, job_id=job["id"],
                      adapter_factory=lambda *_: adapter)
    assert outcome.state is JobState.PAUSED
    assert len(adapter.calls) == 1
    with factory() as session:
        assert [row.state for row in session.scalars(select(InferenceRun))] == [
            InferenceRunState.FAILED
        ]
    recovery = client.get(f"/api/jobs/{job['id']}/recovery").json()["data"]
    assert recovery["unknown_runs"] == 0 and recovery["unknown_usage_runs"] == 1
    assert recovery["actions"][0]["paid"] is True


def test_restart_before_first_call_offers_one_explicit_resume(fake_provider_client, factory):
    client = fake_provider_client
    job_id = _create_job(
        client, book_id=import_sample(client)["book_id"],
        profile_id=_create_profile(client, name="首个请求前中断"), key="restart-before-first",
    )["id"]
    with transaction(factory) as session:
        session.get(Job, job_id).state = JobState.RUNNING
    recover_on_startup(factory)
    recovery = client.get(f"/api/jobs/{job_id}/recovery").json()["data"]
    assert recovery["state"] == "PAUSED"
    assert recovery["actions"][0]["action"] == "resume" and recovery["actions"][0]["paid"]
    assert not _job_row(client.app.state.settings, job_id)["runs"]
    for _ in range(2):
        assert client.post(f"/api/jobs/{job_id}/resume").status_code == 202
    with factory() as session:
        assert session.get(Job, job_id).state is JobState.COMPLETED
        assert len(list(session.scalars(select(InferenceRun)))) == 1


@pytest.mark.parametrize("phase", [
    "timeout", "primary", "review", "after_review", "changed_stage", "changed_window", "corrupt",
])
def test_restart_between_receipt_and_progress(
    fake_provider_client, factory, monkeypatch, phase,
):
    from ndr.jobs import scheduler
    from ndr.jobs.resumption import admit_job_resume
    from ndr.llm.adapters.fake import FakeProviderAdapter

    client = fake_provider_client
    settings = client.app.state.settings
    job_id = _create_job(
        client, book_id=import_sample(client, "第一章 雨\n「带伞了吗？」\n「在书包里。」\n")["book_id"],
        profile_id=_create_profile(client, name="中断边界测试"), key="restart-at-receipt",
        budget={"max_input_tokens": 200_000, "max_recheck_rounds": 2},
    )["id"]
    with transaction(factory) as session:
        job = session.get(Job, job_id)
        job.range_json = json.dumps({**json.loads(job.range_json), "force_reprocess": True})

    adapter = FakeProviderAdapter(script_mode="timeout_once" if phase == "timeout" else "")

    def execute():
        return run_job(factory, settings, job_id=job_id, adapter_factory=lambda *_: adapter)

    point = "_run_recheck_pass" if phase == "after_review" else "save_returned_receipt"
    save = getattr(scheduler, point)
    calls_at_exit = 1 if phase in {"timeout", "primary"} else 2

    def interrupt(*args, **kwargs):
        result = save(*args, **kwargs)
        if len(adapter.calls) == calls_at_exit:
            raise SimulatedExit
        return result

    with monkeypatch.context() as crash:
        crash.setattr(scheduler, point, interrupt)
        with pytest.raises(SimulatedExit):
            execute()

    recover_on_startup(factory)
    assert not recover_on_startup(factory).interrupted_jobs
    assert len(adapter.calls) == calls_at_exit
    if phase == "timeout":
        with factory() as session:
            assert session.get(Job, job_id).state is JobState.NEEDS_RECONCILIATION
            assert session.scalar(select(InferenceRun.state)) is InferenceRunState.UNKNOWN_OUTCOME
        assert execute().state is JobState.NEEDS_RECONCILIATION
        assert len(adapter.calls) == 1
        return
    if phase in {"changed_stage", "changed_window", "corrupt"}:
        from ndr.storage.run_archive import decode_archive, encode_archive

        with transaction(factory) as session:
            job = session.get(Job, job_id)
            checkpoint = json.loads(job.checkpoint_json)
            run = session.get(InferenceRun, checkpoint["review_pass"]["pending"][-1])
            if phase == "changed_stage":
                archive = decode_archive(run.call_archive)
                archive["request"]["review_stage"] = "other"
                run.call_archive = encode_archive(archive)
            elif phase == "changed_window":
                run.window_id = "changed"
                checkpoint["dialogue_receipts"] = {"changed": [run.id]}
                job.checkpoint_json = json.dumps(checkpoint)
            else:
                run.call_archive = b"corrupt"
        for _ in range(2):
            with transaction(factory) as session:
                assert admit_job_resume(session, settings, session.get(Job, job_id))
            assert execute().state is JobState.PARTIAL
            assert len(adapter.calls) == calls_at_exit
        return
    with transaction(factory) as session:
        assert admit_job_resume(session, settings, session.get(Job, job_id))
    outcome = execute()
    assert outcome.state is JobState.COMPLETED, outcome.errors
    # One primary and two different review rounds, independent of the crash point.
    assert len(adapter.calls) == 3
    assert outcome.recheck_calls == 3 - calls_at_exit
    with factory() as session:
        assert list(session.scalars(select(InferenceRun.state))) == [InferenceRunState.SUCCEEDED] * 3
        checkpoint = json.loads(session.get(Job, job_id).checkpoint_json)
        assert list(checkpoint["review_rounds"].values()) == [2]
