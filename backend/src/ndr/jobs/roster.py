"""Chapter character-roster job runner."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import threading
import time
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from ..characters.facts import OriginalIdentitySnapshot
from ..characters.names import valid_display_name
from ..characters.service import (
    chapter_has_body_text,
    complete_textless_chapter,
    roster_messages,
    store_roster_candidates,
)
from ..config import Settings
from ..context.budget import estimate_tokens
from ..diagnostics import log_event, log_failure
from ..domain.enums import CredentialMode, InferenceRunState, JobKind, JobState
from ..ingest.query import load_canonical_text
from ..json_values import json_object
from ..llm.adapters import AdapterSpec, build_adapter
from ..llm.errors import ProviderError, ProviderErrorKind
from ..llm.schemas import RosterOutput
from ..llm.sourced_roster import (
    SOURCED_ROSTER_VERSION,
    SOURCED_ROSTER_VERSIONS,
    compile_isolated_sourced_roster,
    compile_sourced_roster,
    normalize_roster,
)
from ..storage.models import BookVersion, Chapter, InferenceRun, Job
from ..storage.retention_policy import apply_completed_job_retention
from ..storage.transactions import database_error_detail, finish_local_write, sqlite_lock_error
from ..storage.write_queue import writer_job_scope
from .local_finalization import save_returned_receipt
from .output_recovery import pause_for_output

ROSTER_MAX_TOKENS = 2000
_ACTIVE = set()
_GUARD = threading.Lock()
logger = logging.getLogger(__name__)


def roster_job_is_active(job_id: str) -> bool:
    """Local execution is independent of persisted queue/recovery state."""
    from .local_finalization import settlement_pending
    with _GUARD:
        return job_id in _ACTIVE or settlement_pending(job_id)


@dataclass
class RosterJobOutcome:
    job_id: str
    state: JobState
    calls: int = 0
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "state": self.state.value,
            "calls": self.calls,
            "errors": list(self.errors),
        }


def _job_range(job: Job) -> dict[str, Any]:
    return json_object(job.range_json)


def _attempt_usage_json(raw: Any, error: Exception | None = None) -> str | None:
    """Keep adapter-reported charges even when the proposal fails validation."""
    usage = raw.get("_usage") if isinstance(raw, dict) else None
    if usage is None and isinstance(error, ProviderError):
        usage = error.details.get("usage")
    if not isinstance(usage, dict) or usage.get("unknown"):
        return None
    counts = [usage.get(key) for key in ("input_tokens", "output_tokens", "total_tokens")]
    if not any(value is not None for value in counts) or any(
        value is not None and (not isinstance(value, int) or isinstance(value, bool) or value < 0)
        for value in counts
    ):
        return None
    return json.dumps(usage, ensure_ascii=False)


def _build_adapter(settings: Settings, credentials, snapshot: dict[str, Any]):  # noqa: ANN001
    profile_id = str(snapshot.get("profile_id", ""))
    credential_mode = CredentialMode(
        str(snapshot.get("credential_mode", CredentialMode.NONE.value))
    )
    credential_ref = (
        f"model-profile/{profile_id}"
        if credential_mode is not CredentialMode.NONE
        else None
    )
    return build_adapter(
        AdapterSpec(
            protocol=str(snapshot.get("protocol", "chat-completions-compatible")),
            base_url=str(snapshot.get("base_url", "")),
            model=str(snapshot.get("model", "")),
            params=snapshot.get("params", {}) or {},
            credential_mode=credential_mode,
            credential_ref=credential_ref,
            timeout_seconds=settings.llm_timeout_seconds,
            fake_labeling_mode=settings.fake_provider_labels,
            fake_script_mode=settings.fake_provider_script,
        ),
        credentials,
        allow_fake_provider=settings.allow_fake_provider,
    )


def _prepare_input(session, settings, job, version, chapter):
    source_text = load_canonical_text(settings, version)
    protocol = _job_range(job).get("roster_protocol")
    sourced = protocol in SOURCED_ROSTER_VERSIONS
    original = (OriginalIdentitySnapshot(version.id, version.canonical_sha256, source_text)
                if sourced else None)
    messages = roster_messages(session, settings, job, version, chapter,
                               canonical_text=source_text)
    request_data = json.loads(messages[1]["content"].split("任务参数（JSON）：\n", 1)[1]
                              .split("\n\n", 1)[0])
    allowed_ids = {item["character_id"] for item in request_data["existing_characters"]}
    return messages, original, protocol if sourced else "legacy-roster-1", allowed_ids


def _catalog_records(messages):
    data = json.loads(messages[1]["content"].split("任务参数（JSON）：\n", 1)[1]
                      .split("\n\n", 1)[0])
    return data["existing_characters"]


def _catalog_names(messages):
    return {item["character_id"]: item["name"] for item in _catalog_records(messages)
            if isinstance(item.get("name"), str) and item["name"].strip()}


@writer_job_scope
def run_character_roster_job(
    session_factory, settings, *, job_id, credentials=None, adapter_factory=None,
) -> RosterJobOutcome:
    """Always settle unexpected worker failures; serialize re-entry for one job."""
    from .local_finalization import settlement_pending
    if settlement_pending(job_id):
        log_event("job_worker_skipped", job_id=job_id, kind="CHARACTER_ROSTER",
                  reason_code="local_finalization_pending")
        return RosterJobOutcome(job_id, JobState.RUNNING)
    with _GUARD:
        if job_id in _ACTIVE:
            with session_factory() as session:
                job = session.get(Job, job_id)
                log_event("job_worker_skipped", job_id=job_id, kind="CHARACTER_ROSTER",
                          reason_code="worker_already_active")
                return RosterJobOutcome(job_id, job.state if job else JobState.FAILED)
        _ACTIVE.add(job_id)
    previous_runs = set()
    started = time.monotonic()
    result = None
    try:
        with session_factory() as session:
            job = session.get(Job, job_id)
            log_event("job_worker_start", job_id=job_id, kind="CHARACTER_ROSTER",
                      operation="roster", state=job.state.value if job else JobState.FAILED.value,
                      stage="preparing")
            previous_runs = set(session.scalars(select(InferenceRun.id).where(
                InferenceRun.job_id == job_id,
            )))
            if job is not None and job.state is JobState.PAUSING:
                job.state = JobState.PAUSED
                session.commit()
            if job is not None and (job.state in {JobState.COMPLETED, JobState.PAUSED}
                                   or json.loads(job.checkpoint_json or "{}").get("superseded_by")):
                result = RosterJobOutcome(job_id, job.state)
                return result
        result = _run_character_roster_job(
            session_factory, settings, job_id=job_id, credentials=credentials,
            adapter_factory=adapter_factory,
        )
        return result
    except Exception as exc:  # noqa: BLE001 - background exceptions must not leave RUNNING
        from .local_finalization import defer_settlement
        from .roster_receipts import RosterReceiptError

        log_failure("roster_worker_exit", job_id, exc, stage="worker",
                    reason_code="unexpected_worker_error")
        state = (JobState.NEEDS_RECONCILIATION if isinstance(exc, RosterReceiptError)
                 else JobState.FAILED)
        new_calls = 0

        def settle(session, error=exc):
            nonlocal state, new_calls
            job = session.get(Job, job_id)
            if job is not None:
                if job.state in {JobState.COMPLETED, JobState.PAUSED}:
                    return RosterJobOutcome(job_id, job.state)
                if json.loads(job.checkpoint_json or "{}").get("superseded_by"):
                    return RosterJobOutcome(job_id, job.state)
                if not isinstance(error, RosterReceiptError):
                    from ..storage.run_archive import decode_archive

                    attempt = session.scalar(select(InferenceRun).where(
                        InferenceRun.job_id == job_id,
                    ).order_by(InferenceRun.created_at.desc(), InferenceRun.id.desc()).limit(1))
                    if attempt is not None and attempt.state is InferenceRunState.UNKNOWN_OUTCOME:
                        state = JobState.NEEDS_RECONCILIATION
                    if attempt is not None and attempt.state is InferenceRunState.DISPATCHED:
                        try:
                            receipt = decode_archive(attempt.call_archive)
                            returned = (receipt.get("phase") == "returned"
                                        and isinstance(receipt.get("adapter_result"), dict))
                        except ValueError:
                            returned = False
                        if returned:
                            attempt.state = InferenceRunState.FAILED
                            attempt.error_code = "ROSTER_FINALIZATION_FAILED"
                            attempt.usage_json = _attempt_usage_json(receipt["adapter_result"])
                            attempt.elapsed_ms = receipt.get("elapsed_ms")
                        else:
                            state = JobState.NEEDS_RECONCILIATION
                            attempt.state = InferenceRunState.UNKNOWN_OUTCOME
                            attempt.error_code = "UNKNOWN_OUTCOME"
                if job.state is JobState.PAUSING:
                    state = JobState.PAUSED
                job.state = state
                job.last_error = (str(error) if isinstance(error, RosterReceiptError) else
                                  f"人物任务收尾失败（{database_error_detail(error)}）；"
                                  "重试将优先恢复已保存的返回")
                runs = set(session.scalars(select(InferenceRun.id).where(
                    InferenceRun.job_id == job_id,
                )))
                new_calls = len(runs - previous_runs)
                job.progress_json = json.dumps({
                    "stage": state.value.lower(), "calls": len(runs),
                    "receipt_recovery_blocked": isinstance(error, RosterReceiptError),
                })
            return RosterJobOutcome(job_id, state, calls=new_calls, errors=[type(error).__name__])

        def persist_exit(error=exc):
            from .local_finalization import PendingLocalWrite
            if isinstance(error, PendingLocalWrite):
                error.persist()
            return finish_local_write(session_factory, settle, job_id=job_id)

        try:
            result = persist_exit()
            return result
        except Exception as settlement_error:
            log_failure("roster_exit_write", job_id, settlement_error)
            defer_settlement(session_factory, job_id, persist_exit)
            result = RosterJobOutcome(job_id, JobState.RUNNING, calls=new_calls,
                                      errors=["本地状态保存等待中，不会重新调用模型"])
            return result
    finally:
        if result is not None:
            log_event("job_worker_finished", job_id=job_id, kind="CHARACTER_ROSTER",
                      operation="roster", state=result.state.value, calls=result.calls,
                      reason_code="worker_returned",
                      elapsed_ms=int((time.monotonic() - started) * 1000))
        with _GUARD:
            _ACTIVE.discard(job_id)


def _run_character_roster_job(
    session_factory: sessionmaker[Session],
    settings: Settings,
    *,
    job_id: str,
    credentials=None,  # noqa: ANN001
    adapter_factory=None,  # noqa: ANN001
) -> RosterJobOutcome:
    outcome = RosterJobOutcome(job_id=job_id, state=JobState.QUEUED)

    with session_factory() as session:
        job = session.get(Job, job_id)
        use_repair = (
            job is not None
            and _job_range(job).get("roster_repair_protocol") == "roster-repair-1"
        )
    if use_repair:
        from .roster_pipeline import run_repaired_roster_job
        return run_repaired_roster_job(
            session_factory, settings, job_id=job_id, credentials=credentials,
            adapter_factory=adapter_factory,
        )

    with session_factory() as session:
        job = session.get(Job, job_id)
        if job is None or job.kind is not JobKind.CHARACTER_ROSTER:
            outcome.state = JobState.FAILED
            outcome.errors.append("job_not_found")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="preparing", reason_code="job_not_found")
            return outcome
        version = session.get(BookVersion, job.book_version_id)
        chapter_id = str(_job_range(job).get("chapter_id", ""))
        chapter = session.get(Chapter, chapter_id)
        if version is None or chapter is None or chapter.book_version_id != version.id:
            job.state = JobState.FAILED
            job.last_error = "人物分析任务缺少有效章节"
            session.commit()
            outcome.state = JobState.FAILED
            outcome.errors.append("invalid_chapter")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="preparing", reason_code="invalid_chapter")
            return outcome

        if not chapter_has_body_text(session, settings, version, chapter):
            roster = complete_textless_chapter(session, chapter)
            roster.analysis_job_id = job.id
            job.state = JobState.COMPLETED
            job.last_error = None
            job.progress_json = json.dumps({
                "stage": "completed", "calls": 0, "candidate_count": 0,
                "skipped_reason": "no_text", "message": "本章没有正文文字，已完成，无需人物识别",
            }, ensure_ascii=False)
            job.checkpoint_json = job.progress_json
            session.commit()
            outcome.state = JobState.COMPLETED
            return outcome

        chapter_start, chapter_end = chapter.start_cp, chapter.end_cp
        try:
            messages, original, protocol, allowed_character_ids = _prepare_input(
                session, settings, job, version, chapter,
            )
        except Exception as exc:  # noqa: BLE001 - no call or partial candidate writes
            log_failure("roster_input", job_id, exc, stage="preparing",
                        reason_code="invalid_roster_input")
            job.state = JobState.FAILED
            job.last_error = f"人物分析输入准备失败：{exc}"
            job.progress_json = json.dumps({"stage": "failed", "calls": 0}, ensure_ascii=False)
            session.commit()
            outcome.state = JobState.FAILED
            outcome.errors.append("invalid_roster_input")
            return outcome
        from .roster_receipts import returned_attempt

        restored = returned_attempt(session, job, chapter.id, messages, protocol)
        snapshot = json.loads(job.profile_snapshot_json or "{}")
        if not restored:
            if adapter_factory is not None:
                adapter = adapter_factory(job, snapshot)
            else:
                try:
                    adapter = _build_adapter(settings, credentials, snapshot)
                except ProviderError as exc:
                    log_failure("roster_adapter", job_id, exc, stage="preparing",
                                reason_code="adapter_unavailable")
                    job.state = JobState.FAILED
                    job.last_error = f"{exc.code.value}: {exc.message}"
                    session.commit()
                    outcome.state = JobState.FAILED
                    outcome.errors.append(exc.code.value)
                    return outcome
        budget = json.loads(job.budget_json or "{}")
        max_input_tokens = budget.get("max_input_tokens")
        estimated_tokens = sum(estimate_tokens(message["content"]) for message in messages)
        configured = (snapshot.get("params") or {}).get("max_tokens")
        output_limit = (configured if type(configured) is int and configured > 0
                        else ROSTER_MAX_TOKENS)
        remaining = (int(max_input_tokens) - estimated_tokens
                     if max_input_tokens is not None else None)
        if (not restored and remaining is not None
                and remaining < min(ROSTER_MAX_TOKENS, output_limit)):
            job.state = JobState.BUDGET_EXHAUSTED
            job.last_error = "剩余 Token 额度不足以分析本章人物"
            job.progress_json = json.dumps({"stage": "budget_exhausted"}, ensure_ascii=False)
            session.commit()
            outcome.state = JobState.BUDGET_EXHAUSTED
            log_event("job_blocked", job_id=job_id, stage="budget",
                      reason_code="input_budget_exhausted")
            return outcome
        fingerprint = hashlib.sha256(
            json.dumps(messages, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()
        chapter_id_value = chapter.id

    started = time.monotonic()
    request_payload = {
        "task": "roster", "roster_protocol": protocol, "messages": messages,
        "max_tokens": output_limit, "json_object": True, "target_quote_ids": [],
    }
    if remaining is not None and remaining < output_limit:
        # A profile value normally wins over the request fallback. Respect the
        # smaller reservation when the batch has a finite remaining allowance.
        request_payload["max_tokens_override"] = remaining
    from ..storage.run_archive import save_run_archive
    if restored:
        _, archive, allowed_character_ids = restored
        request_payload = archive["request"]
        elapsed_ms = archive.get("elapsed_ms")
        run_id = restored[0].id
    else:
        def prepare_dispatch(session):
            current = session.get(Job, job_id)
            if current.state in {JobState.PAUSING, JobState.PAUSED, JobState.COMPLETED}:
                raise RuntimeError("任务已停止，不派发模型调用")
            current.state = JobState.RUNNING
            current.progress_json = json.dumps({"stage": "running", "calls": 0})
            run = InferenceRun(
                job_id=job_id, window_id=f"roster:{chapter_id_value}",
                profile_snapshot_json=current.profile_snapshot_json or "{}",
                request_fingerprint=fingerprint, state=InferenceRunState.DISPATCHED,
            )
            save_run_archive(run, request_payload)
            session.add(run)
            session.flush()
            return run.id

        run_id = finish_local_write(session_factory, prepare_dispatch, job_id=job_id)
    known_character_names = _catalog_names(request_payload["messages"])
    raw = None
    outcome.calls = 0 if restored else 1
    log_event("roster_call_restored" if restored else "roster_call_start",
              job_id=job_id, run_id=run_id, window_id=f"roster:{chapter_id_value}",
              stage="primary", restored=bool(restored), calls=outcome.calls, attempt=1)
    call_stage = "provider_call"
    try:
        raw = (archive["adapter_result"] if restored else
               asyncio.run(adapter.generate_labels(deepcopy(request_payload))))
        elapsed_ms = elapsed_ms if restored else int((time.monotonic() - started) * 1000)
        log_event("roster_call_returned", job_id=job_id, run_id=run_id,
                  window_id=f"roster:{chapter_id_value}", stage="primary", restored=bool(restored),
                  elapsed_ms=elapsed_ms,
                  usage_unknown=_attempt_usage_json(raw) is None)
        call_stage = "receipt_save"
        def persist_returned(session):
            run = session.get(InferenceRun, run_id)
            if not restored:
                save_run_archive(run, request_payload, raw=raw,
                                 elapsed_ms=elapsed_ms, phase="returned")
            run.elapsed_ms = elapsed_ms
            run.usage_json = _attempt_usage_json(raw)
        save_returned_receipt(session_factory, persist_returned, job_id=job_id)
        call_stage = "validation"
        if not isinstance(raw, dict):
            raise ValueError("人物提案必须是对象")
        payload = {
            key: value
            for key, value in raw.items()
            if not str(key).startswith("_")
        }
        identity_facts = None
        diagnostics = {}
        if protocol == SOURCED_ROSTER_VERSION:
            output, identity_facts, diagnostics = compile_isolated_sourced_roster(
                normalize_roster(payload), original=original,
                chapter_start=chapter_start, chapter_end=chapter_end,
                allowed_character_ids=allowed_character_ids, source_ref=run_id,
                known_character_names=known_character_names,
            )
        elif protocol in SOURCED_ROSTER_VERSIONS:
            output, identity_facts = compile_sourced_roster(
                payload, original=original, chapter_start=chapter_start, chapter_end=chapter_end,
                allowed_character_ids=allowed_character_ids, source_ref=run_id,
                known_character_names=known_character_names,
            )
        else:
            output = RosterOutput.model_validate(payload)
        if any(person.character_id and person.character_id not in allowed_character_ids
               for person in output.characters):
            raise ValueError("人物引用了未提供的全书人物 ID")
        if any(person.character_id and not person.evidence_refs for person in output.characters):
            raise ValueError("关联已有全书人物必须提供原文证据")
        if any(not valid_display_name(person.name) for person in output.characters):
            raise ValueError("每个新人物必须填写简短 name（姓名或称呼），不能用描述或编号替代")
        if any(person.real_name and (
            not valid_display_name(person.real_name) or not person.evidence_refs)
               for person in output.characters):
            raise ValueError("真实姓名必须有原文证据且为简短姓名")
    except Exception as exc:  # noqa: BLE001
        log_failure("roster_call", job_id, exc, run_id=run_id,
                    window_id=f"roster:{chapter_id_value}", stage=call_stage,
                    reason_code="roster_call_failed", restored=bool(restored),
                    elapsed_ms=int((time.monotonic() - started) * 1000))
        from .local_finalization import PendingLocalWrite
        if isinstance(exc, PendingLocalWrite):
            raise
        unknown = isinstance(exc, ProviderError) and exc.kind in {
            ProviderErrorKind.TIMEOUT, ProviderErrorKind.UNKNOWN_OUTCOME,
        }
        with session_factory() as session:
            job = session.get(Job, job_id)
            run = session.get(InferenceRun, run_id)
            if run is not None:
                if not restored:
                    save_run_archive(run, request_payload, raw=raw, error=exc,
                                     elapsed_ms=int((time.monotonic() - started) * 1000),
                                     phase="returned")
                run.state = (InferenceRunState.UNKNOWN_OUTCOME if unknown
                             else InferenceRunState.FAILED)
                run.error_code = (exc.code.value if isinstance(exc, ProviderError)
                                  else "INVALID_MODEL_OUTPUT")
                if not restored:
                    run.elapsed_ms = int((time.monotonic() - started) * 1000)
                run.usage_json = _attempt_usage_json(raw, exc)
            outcome.state = JobState.NEEDS_RECONCILIATION if unknown else JobState.FAILED
            if job is not None:
                job.state = outcome.state
                job.last_error = (f"{exc.code.value}: 人物分析失败：{exc}"
                                  if isinstance(exc, ProviderError) else f"人物分析失败：{exc}")
                job.progress_json = json.dumps({"stage": job.state.value.lower(), "calls": 1})
                if (call_stage == "validation" and isinstance(exc, ValueError)
                        or isinstance(exc, ProviderError)
                        and exc.kind is ProviderErrorKind.INVALID_OUTPUT):
                    pause_for_output(job, str(exc), error=exc, calls=1)
                    outcome.state = job.state
                session.commit()
            outcome.errors.append("invalid_model_output")
            return outcome

    def finalize(session):  # noqa: ANN001 - local transaction callback
        job = session.get(Job, job_id)
        version = session.get(BookVersion, job.book_version_id) if job is not None else None
        chapter = session.get(Chapter, chapter_id_value) if version is not None else None
        if job is None or version is None or chapter is None:
            outcome.state = JobState.FAILED
            outcome.errors.append("job_not_found")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="preparing", reason_code="job_not_found")
            return outcome
        if job.state in {JobState.PAUSING, JobState.PAUSED, JobState.PARTIAL}:
            job.state = JobState.PAUSED
            job.progress_json = json.dumps({"stage": "paused", "calls": 1})
            outcome.state = JobState.PAUSED
            return outcome
        try:
            with session.begin_nested():
                roster = store_roster_candidates(
                    session, version=version, chapter=chapter, output=output, job_id=job.id,
                    allow_overwrite_manual=bool(
                        _job_range(job).get("allow_overwrite_manual", False)),
                    identity_facts=identity_facts, original=original,
                    identity_catalog=_catalog_records(request_payload["messages"]),
                )
        except Exception as exc:  # noqa: BLE001 - persist charged storage failures
            if sqlite_lock_error(exc):
                raise
            log_failure("roster_storage", job_id, exc, run_id=run_id,
                        window_id=f"roster:{chapter_id_value}", stage="candidate_save",
                        reason_code="roster_storage_failed")
            run = session.get(InferenceRun, run_id)
            if run is not None:
                run.state = InferenceRunState.FAILED
                run.error_code = "ROSTER_STORAGE_FAILED"
                run.elapsed_ms = elapsed_ms
                run.usage_json = _attempt_usage_json(raw)
            job.state = JobState.FAILED
            detail = database_error_detail(exc) if isinstance(exc, OperationalError) else str(exc)
            job.last_error = f"人物保存失败：{detail}"
            job.progress_json = json.dumps({"stage": "failed", "calls": 1}, ensure_ascii=False)
            outcome.state = JobState.FAILED
            outcome.errors.append("roster_storage_failed")
            return outcome
        run = session.get(InferenceRun, run_id)
        if run is not None:
            run.state = InferenceRunState.SUCCEEDED
            run.error_code = None
            run.elapsed_ms = elapsed_ms
            run.usage_json = _attempt_usage_json(raw)
        job.state = JobState.COMPLETED
        job.last_error = None
        job.checkpoint_json = json.dumps(
            {
                "roster_version": roster.version,
                "candidate_count": len(output.characters),
                "proposal_diagnostics": diagnostics,
                "calls": 1,
            },
            ensure_ascii=False,
        )
        job.progress_json = json.dumps(
            {
                "stage": "completed",
                "calls": 1,
                "candidate_count": len(output.characters),
                "proposal_diagnostics": diagnostics,
            },
            ensure_ascii=False,
        )
        apply_completed_job_retention(
            session, job, keep_call_details=settings.retain_completed_call_details,
        )
        outcome.state = JobState.COMPLETED
    finish_local_write(session_factory, finalize)
    return outcome
