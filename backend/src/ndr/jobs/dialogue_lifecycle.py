"""Local dialogue finalization and exact returned-receipt recovery; never sends requests."""

from __future__ import annotations

import json
import threading

from sqlalchemy import select

from ..domain.enums import InferenceRunState, JobKind, JobState
from ..llm.errors import KIND_TO_CODE, ProviderError, ProviderErrorKind
from ..llm.receipt import ProviderResult
from ..storage.models import InferenceRun, Job, JobWindow
from ..storage.run_archive import decode_archive
from ..storage.transactions import database_error_detail, finish_local_write

DIALOGUE_KINDS = {JobKind.INFERENCE, JobKind.RECHECK, JobKind.RECOMPUTE}
_guard = threading.Lock()
_active: set[str] = set()


class DispatchPaused(Exception):
    """A pause was committed before the next remote attempt was admitted."""


class ReceiptRecoveryError(ValueError):
    """Only fixed, safe local recovery diagnostics, never provider content."""


def dialogue_job_is_active(job_id: str) -> bool:
    """Persisted pause/failure can precede the worker's final local release."""
    from .local_finalization import settlement_pending
    with _guard:
        return job_id in _active or settlement_pending(job_id)


def acquire(job_id: str) -> bool:
    from .local_finalization import settlement_pending
    with _guard:
        if job_id in _active or settlement_pending(job_id):
            return False
        _active.add(job_id)
        return True


def release(job_id: str) -> None:
    with _guard:
        _active.discard(job_id)


def returned_archive(run):
    try:
        archive = decode_archive(run.call_archive)
    except ValueError:
        return None
    if archive.get("phase") != "returned":
        return None
    if not isinstance(archive.get("adapter_result"), dict) and not isinstance(
        archive.get("error"), dict
    ):
        return None
    return archive


def settle_interrupted(factory, job_id: str, error: Exception, *, startup=False) -> JobState:
    """Close an exited worker, retaining completed data and unknown-call protection."""
    def finish(session):
        job = session.get(Job, job_id)
        if job is None:
            return JobState.FAILED
        if job.state in {JobState.COMPLETED, JobState.PAUSED}:
            return job.state
        rows = list(session.scalars(select(JobWindow).where(JobWindow.job_id == job_id)))
        completed = {row.window_id for row in rows if row.state is JobState.COMPLETED}
        checkpoint = json.loads(job.checkpoint_json or "{}")
        pending_reviews = set(checkpoint.get("review_pass", {}).get("pending", ()))
        unfinished = {row.window_id for row in rows if row.state is not JobState.COMPLETED}
        receipts: dict[str, list[str]] = {}
        unknown: set[str] = set()
        runs = list(session.scalars(select(InferenceRun).where(
            InferenceRun.job_id == job_id,
        ).order_by(InferenceRun.created_at, InferenceRun.id)))
        latest = {run.window_id: run.id for run in runs}
        for run in runs:
            archive = returned_archive(run)
            if archive is not None:
                raw = archive.get("adapter_result")
                raw = raw if isinstance(raw, dict) else {}
                remote_error = archive.get("error")
                remote_error = remote_error if isinstance(remote_error, dict) else {}
                details = remote_error.get("details")
                details = details if isinstance(details, dict) else {}
                usage = raw.get("_usage") or details.get("usage")
                if isinstance(usage, dict) and not usage.get("unknown"):
                    run.usage_json = json.dumps(usage, ensure_ascii=False)
                run.elapsed_ms = archive.get("elapsed_ms") or run.elapsed_ms
                # The transport archive is committed before the result is classified.
                # A timeout record is evidence of an uncertain call, never a usable answer.
                kind = remote_error.get("kind")
                if kind in {ProviderErrorKind.TIMEOUT, ProviderErrorKind.UNKNOWN_OUTCOME}:
                    if run.state is InferenceRunState.DISPATCHED:
                        run.state = InferenceRunState.UNKNOWN_OUTCOME
                        run.error_code = KIND_TO_CODE[kind].value
                        unknown.add(run.window_id)
                    continue
                if (run.state is InferenceRunState.FAILED and kind in {
                    ProviderErrorKind.RATE_LIMITED, ProviderErrorKind.CONNECTION_FAILED,
                }):
                    continue  # A settled backoff attempt is not a pending result.
                # Reviews can share the ID of an already committed primary window.
                if (run.window_id in unfinished or run.id in pending_reviews
                        or run.state is InferenceRunState.DISPATCHED):
                    receipts.setdefault(run.window_id, []).append(run.id)
                if run.state is InferenceRunState.DISPATCHED:
                    # Receipt exists, but semantic application did not finish.
                    run.state = InferenceRunState.FAILED
                    run.error_code = "LOCAL_FINALIZATION_FAILED"
            elif (run.state is InferenceRunState.DISPATCHED or
                  run.window_id not in completed and run.id == latest[run.window_id]
                  and run.state in {
                      InferenceRunState.UNKNOWN_OUTCOME, InferenceRunState.SUCCEEDED,
                  }):
                run.state = InferenceRunState.UNKNOWN_OUTCOME
                run.error_code = "UNKNOWN_OUTCOME"
                unknown.add(run.window_id)
        # A second interruption must not turn a missing/corrupt receipt into permission
        # to call the model again. Successful writes consume these IDs atomically.
        for key, ids in checkpoint.get("dialogue_receipts", {}).items():
            if ids:
                receipts[key] = list(dict.fromkeys([*ids, *receipts.get(key, [])]))
        checkpoint["dialogue_receipts"] = receipts
        job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
        for row in rows:
            if row.state is JobState.COMPLETED:
                continue
            if row.window_id in unknown:
                row.state = JobState.NEEDS_RECONCILIATION
            elif row.state is JobState.RUNNING:
                row.state = JobState.FAILED
        if unknown:
            job.state = JobState.NEEDS_RECONCILIATION
        elif job.state is JobState.PAUSING or (startup and not runs and not completed):
            job.state = JobState.PAUSED
        else:
            job.state = JobState.PARTIAL if completed else JobState.FAILED
        if isinstance(error, DispatchPaused) and job.state is JobState.PAUSED:
            job.progress_json = json.dumps({"stage": "paused", "windows_done": len(completed)})
            job.last_error = None
            return job.state
        detail = database_error_detail(error)
        from .local_finalization import PendingLocalWrite
        if isinstance(error, PendingLocalWrite):
            detail = "模型返回后的本地保存曾被阻塞"
        if isinstance(error, ReceiptRecoveryError):
            detail = str(error)
        if startup:
            detail = f"进程重启，{detail}"
        if unknown:
            next_step = "部分调用结果未知，不会自动重发。"
        elif receipts:
            next_step = "已有返回保留，可从任务详情恢复。"
        elif not runs:
            next_step = "尚未派发模型调用，可以重新开始任务。"
        else:
            next_step = "已完成结果保持有效，请从任务详情查看下一步。"
        job.last_error = f"对白任务执行中断：{detail}；{next_step}"
        progress = json.loads(job.progress_json or "{}")
        job.progress_json = json.dumps({
            **progress, "stage": "interrupted", "error_type": detail,
            "windows_done": sum(row.state is JobState.COMPLETED for row in rows),
        }, ensure_ascii=False)
        return job.state

    return finish_local_write(factory, finish, job_id=job_id)


def restore_dispatch(session, *, job_id, window_id, request, snapshot, fingerprint):
    """Reuse only the latest receipt for this exact stage and frozen request."""
    job = session.get(Job, job_id)
    ids = json.loads(job.checkpoint_json or "{}").get("dialogue_receipts", {}).get(window_id, [])
    stage = request.get("review_stage")
    found_stage = False
    for run_id in reversed(ids):
        run = session.get(InferenceRun, run_id)
        archive = returned_archive(run) if run is not None else None
        if (run is None or run.job_id != job_id or run.window_id != window_id
                or archive is None):
            raise ReceiptRecoveryError("保存的对白调用回执不完整，请核实原任务；不会自动重发")
        saved_request = archive.get("request", {})
        if saved_request.get("review_stage") != stage:
            continue
        found_stage = True
        if (run.request_fingerprint != fingerprint or saved_request != request
                or json.loads(run.profile_snapshot_json or "{}") != (snapshot or {})):
            # A format correction has the same stage but a different request.
            # Replay its earlier primary first, then the exact saved correction.
            continue
        error = archive.get("error")
        if error:
            restored = ProviderError(
                ProviderErrorKind(error["kind"]), error["message"],
                details=error.get("details"), receipt=archive.get("provider_receipt"),
            )
            restored.dispatch_attempts = 0
            return None, restored, run.id, run.elapsed_ms or 0
        result = ProviderResult(archive["adapter_result"], receipt=archive.get("provider_receipt"))
        result.restored_attempt = True
        result.dispatch_attempts = 0
        return result, None, run.id, run.elapsed_ms or 0
    if found_stage or (ids and stage is None):
        raise ReceiptRecoveryError("对白回执与当前人物、原文或模型配置不一致；不会自动重发")
    return None


def verify_review_step(checkpoint, *, parent, round_index, window_ids):
    """A pending receipt must still be the next part of this review round."""
    step = checkpoint.get("review_pass", {})
    pending = set(step.get("pending", ()))
    if not pending:
        return
    expected = {key for key, ids in checkpoint.get("dialogue_receipts", {}).items()
                if pending.intersection(ids)}
    if not expected:
        return  # The previous attempt was explicitly reconciled or ended in backoff.
    done = set(step.get("done", ()))
    next_id = next((key for key in window_ids if key not in done), None)
    if step.get("parent") != parent or step.get("round") != round_index or expected != {next_id}:
        raise ReceiptRecoveryError("待保存复核与当前窗口或轮次不一致；不会自动重发")


def verify_receipts(session, *, job_id, window_id, snapshot, fingerprint_for, primary):
    """Verify the frozen chain and prefer its last correction over a newly repairable primary."""
    job = session.get(Job, job_id)
    ids = json.loads(job.checkpoint_json or "{}").get("dialogue_receipts", {}).get(window_id, [])
    correction = None
    matched_primary = False
    for run_id in ids:
        run = session.get(InferenceRun, run_id)
        archive = returned_archive(run) if run is not None else None
        if (run is None or run.job_id != job_id or run.window_id != window_id
                or archive is None):
            raise ReceiptRecoveryError("保存的对白调用回执不完整；不会自动重发")
        request = archive.get("request")
        if (not isinstance(request, dict)
                or json.loads(run.profile_snapshot_json or "{}") != (snapshot or {})
                or fingerprint_for(request, snapshot) != run.request_fingerprint):
            raise ReceiptRecoveryError("保存的对白回执或模型配置已改变；不会自动重发")
        if request.get("review_stage"):
            continue
        if request == primary:
            matched_primary = True
            correction = None
        elif matched_primary:
            messages = request.get("messages")
            if (not isinstance(messages, list) or messages[:-1] != primary["messages"]
                    or not isinstance(messages[-1], dict) or messages[-1].get("role") != "user"
                    or not str(messages[-1].get("content")).startswith("上一次输出无效：")
                    or {k: v for k, v in request.items()
                        if k not in {"messages", "max_tokens_override"}}
                    != {k: v for k, v in primary.items() if k != "messages"}):
                raise ReceiptRecoveryError("纠错请求与原始对白请求不一致；不会自动重发")
            correction = request
    return correction
