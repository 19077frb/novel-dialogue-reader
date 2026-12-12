"""单进程调度器。

- **每个窗口一次有效提交**：按文档顺序执行，完成即写检查点；再次运行跳过已完成窗口。
- **网络调用与数据库事务分离**：调用前用短事务写 PREPARED → DISPATCHED 并提交；
  适配器调用期间不持有事务；返回后用另一个事务应用结果并结算用量。
- **未知结果不自动重发**：DISPATCHED 却没有落库结果的尝试（进程中断、超时）标为
  `UNKNOWN_OUTCOME`，窗口与任务进入 `NEEDS_RECONCILIATION`，等用户显式决定。
- **缓存命中不调用模型**：同语义输入（含 horizon/阅读模式/提示版本/策略版本）直接复用。
- **预算**：调用前按估算预留、调用后按 usage 结算；未知用量按预留口径计入并单独标记。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Callable
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Bundle, Session, sessionmaker

from ..characters.input_view import IDENTITY_INPUT_VERSION, project_identity_state
from ..characters.service import confirmed_roster_context, list_book_characters
from ..config import Settings
from ..context.answer_batches import dispatch_plan
from ..context.budget import DEFAULT_POLICY, BudgetPolicy, estimate_tokens, policy_for_version
from ..context.full_source import FullContextError
from ..context.recheck import plan_recheck, route_window
from ..context.service import load_window_inputs, plan_range
from ..context.window_builder import ProcessingWindow, WindowPlan, plan_windows
from ..diagnostics import log_event, log_failure
from ..domain.enums import (
    AnnotationSource,
    AnnotationStatus,
    CredentialMode,
    InferenceRunState,
    JobKind,
    JobState,
    QuoteKind,
    ReadingMode,
    SpeakerBasis,
)
from ..json_values import json_object as _json_of
from ..json_values import json_string_list as _json_list
from ..llm.adapter import FAKE_PROVIDER_PROTOCOL, PROTOCOL_CAPABILITIES, ProviderAdapter
from ..llm.adapters import AdapterSpec, build_adapter
from ..llm.errors import ProviderError, ProviderErrorKind
from ..llm.expression_task import (
    PRODUCTION_CACHE_VERSION,
    PRODUCTION_EXPRESSION_VERSION,
    bind_sent_identity_profiles,
    build_production_expression_task,
)
from ..llm.prompts import LABELING_PROMPT_VERSION
from ..llm.prompts.labeling import DATA_DELIMITER, escape_data_markers
from ..llm.validation import parse_and_validate
from ..scenes.acceptance import ACCEPTANCE_POLICY_VERSION
from ..scenes.engine import apply_window
from ..scenes.runner import _messages_for, _restore_output_references, _targets_for
from ..scenes.state import ConfirmedCharacter, SceneState, SpeakerSlot
from ..storage.cache import (
    CACHE_SCHEMA_VERSION,
    CacheKeyParts,
    ResultCacheStore,
    compute_cache_key,
    fingerprint,
)
from ..storage.chapter_status import complete_chapter_automatically
from ..storage.models import (
    Annotation,
    BookCharacter,
    BookVersion,
    Chapter,
    InferenceRun,
    Job,
    JobWindow,
    ModelProfile,
    Quote,
    Scene,
    SpeakerGroup,
)
from ..storage.retention_policy import apply_completed_job_retention
from ..storage.transactions import local_write_session
from ..storage.write_queue import writer_job_scope
from .dialogue_lifecycle import DispatchPaused, verify_review_step
from .expression_pipeline import (
    ReviewedExpression,
    cached_proposal,
    restore_primary,
    run_review_pipeline,
    selected,
)
from .local_finalization import read_job_route, save_returned_receipt
from .output_recovery import output_truncated, pause_for_output
from .roster import run_character_roster_job
from .service import (
    credential_mode_of,
    credential_reference,
    processing_snapshot,
    profile_for_job,
    spent_tokens,
)

SCHEDULER_VERSION = "scheduler-1"

# 只有限流或连接尚未建立才允许自动重试；超时/网络中断不能自动重发。
AUTO_RETRY_KINDS = {ProviderErrorKind.RATE_LIMITED, ProviderErrorKind.CONNECTION_FAILED}
DEFAULT_LEASE_SECONDS = 900
LABELING_MAX_TOKENS = 800
OUTPUT_BASE_TOKENS = 256
OUTPUT_TOKENS_PER_TARGET = 128
# Count adapter dispatches within one worker, including transport retries and unknown outcomes.
_diagnostic_dispatches: ContextVar[int | None] = ContextVar("dialogue_dispatches", default=None)


def _output_token_reserve(snapshot: dict[str, Any] | None, target_count: int) -> int:
    """按契约规模预留输出，并受配置的 max_tokens 上限约束。"""

    params = (snapshot or {}).get("params", {}) or {}
    try:
        requested_max = max(0, int(params.get("max_tokens", LABELING_MAX_TOKENS)))
    except (TypeError, ValueError):
        requested_max = LABELING_MAX_TOKENS
    structural_estimate = OUTPUT_BASE_TOKENS + OUTPUT_TOKENS_PER_TARGET * target_count
    return min(requested_max, structural_estimate)


TERMINAL_STATES = {
    JobState.COMPLETED,
    JobState.FAILED,
    JobState.BUDGET_EXHAUSTED,
    JobState.PAUSED,
    JobState.NEEDS_RECONCILIATION,
}
STOP_STATES = TERMINAL_STATES | {JobState.PARTIAL}
_LABEL_KINDS = frozenset(QuoteKind)


@dataclass
class JobRunOutcome:
    job_id: str
    state: JobState
    windows_total: int = 0
    windows_done: int = 0
    cached_windows: int = 0
    calls: int = 0
    unknown_runs: int = 0
    # 成本路由与局部复核的计数（默认都是 0；不是估计值）
    strong_windows: int = 0
    recheck_windows: int = 0
    recheck_targets: int = 0
    recheck_calls: int = 0
    budget_exhausted: bool = False
    errors: list[str] = field(default_factory=list)
    usage: dict[str, int] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "state": self.state.value,
            "windows_total": self.windows_total,
            "windows_done": self.windows_done,
            "cached_windows": self.cached_windows,
            "calls": self.calls,
            "unknown_runs": self.unknown_runs,
            "strong_windows": self.strong_windows,
            "recheck_windows": self.recheck_windows,
            "recheck_targets": self.recheck_targets,
            "recheck_calls": self.recheck_calls,
            "budget_exhausted": self.budget_exhausted,
            "errors": list(self.errors),
            "usage": self.usage,
        }


def _budget_of(job: Job) -> dict[str, Any]:
    return _json_of(job.budget_json)


def _format_retry_limit(job: Job) -> int:
    return min(5, max(0, int(_budget_of(job).get("max_format_retries", 1))))


def _range_of(job: Job) -> dict[str, Any]:
    return _json_of(job.range_json)


def _reading_mode_of(job: Job) -> ReadingMode:
    try:
        return ReadingMode(_range_of(job).get("reading_mode", ReadingMode.INITIAL.value))
    except ValueError:
        return ReadingMode.INITIAL


def _load_state(job: Job) -> SceneState:
    return SceneState.from_snapshot(_json_of(job.checkpoint_json).get("scene_state"))


def _confirmed_character(character: BookCharacter) -> ConfirmedCharacter:
    return ConfirmedCharacter(
        character_id=character.id,
        canonical_name=character.canonical_name or "",
        aliases=tuple(_json_list(character.aliases_json)),
        description=character.description or "",
        source=character.source.value,
        user_confirmed=character.user_confirmed,
        confirmation_source=character.confirmation_source or "unknown",
    )


def _apply_confirmed_roster(
    session: Session,
    job: Job,
    version: BookVersion,
    state: SceneState,
    window=None,
) -> tuple[bool, str | None]:
    """把用户确认的人物与 POV 注入场景状态；返回是否可继续。"""

    chapter_id = _range_of(job).get("chapter_id")
    if not chapter_id:
        return _prepare_identity_view(session, job, version, state, window)
    roster, characters = confirmed_roster_context(session, version, str(chapter_id))
    if roster is None:
        return False, "请先分析并确认本章人物，再选择本章主人公"
    if roster.status.value != "CONFIRMED":
        return False, "请先完成本章人物确认并选择本章主人公"
    if not characters:
        return False, "本章已确认人物为空，请重新确认"
    state.confirmed_characters = [_confirmed_character(person) for person in characters]
    people = list_book_characters(session, version)
    state.book_characters = [_confirmed_character(person) for person in people]
    state.pov_character_id = roster.pov_character_id
    if _range_of(job).get("identity_input_version") is None:
        state.sync_confirmed_participants()
    if state.pov_character_id not in {item.character_id for item in state.confirmed_characters}:
        return False, "本章主人公不在已确认人物中，请重新确认"
    return _prepare_identity_view(session, job, version, state, window, people=people)


def _prepare_identity_view(session, job, version, state, window=None, *, people=None):
    from ..llm.expression_review import ADJUDICATION_VERSION

    scope = _range_of(job)
    if scope.get("adjudication_protocol") not in (None, ADJUDICATION_VERSION):
        return False, "裁决规则版本不受支持，不能继续此任务"
    requested = scope.get("identity_input_version")
    if requested is None:
        return (
            (False, "短协议任务缺少冻结的人物输入版本")
            if scope.get("output_protocol")
            else (True, None)
        )
    if requested != IDENTITY_INPUT_VERSION:
        return False, "人物输入版本不受支持，不能继续旧任务"
    mode = _reading_mode_of(job)
    horizon = version.canonical_length_cp
    if mode is ReadingMode.INITIAL:
        horizon = (
            max((f.end_cp for f in window.fragments), default=0)
            if window
            else int(scope.get("end_cp") or version.canonical_length_cp)
        )
        explicit = scope.get("visible_horizon_cp")
        if explicit is not None:
            horizon = min(horizon, int(explicit))
    try:
        from ..characters.prompt_catalog import check_version

        prompt_version = scope.get("identity_prompt_version")
        check_version(prompt_version)
        state.identity_prompt_version = prompt_version
        state.nonperson_policy_version = scope.get("nonperson_policy_version")
        project_identity_state(
            state,
            people if people is not None else list_book_characters(session, version),
            version,
            reading_mode=mode,
            horizon=horizon,
        )
        state.sync_confirmed_participants()
        output_protocol = scope.get("output_protocol")
        if output_protocol is not None and output_protocol != PRODUCTION_EXPRESSION_VERSION:
            raise ValueError("不支持的对白输出协议")
        if output_protocol and window is not None:
            state.production_expression_task = build_production_expression_task(
                window, state, auxiliary_protocol=scope.get("auxiliary_protocol"),
                identity_prompt_version=prompt_version,
            )
    except (ValueError, TypeError, KeyError) as exc:
        return False, f"人物资料无法安全读取：{exc}"
    return True, None


def _preflight_scene(
    session: Session,
    job: Job,
    version: BookVersion,
    outcome: JobRunOutcome,
    window: ProcessingWindow | None = None,
) -> SceneState | None:
    """规划及派发前检查当前人物。结果落库前仍须另行核对身份输入。"""
    state = _load_state(job)
    ready, reason = _apply_confirmed_roster(session, job, version, state, window)
    if ready:
        return state
    job.state = JobState.FAILED
    job.last_error = reason
    job.progress_json = json.dumps({"stage": "roster_not_confirmed"})
    session.commit()
    outcome.state = JobState.FAILED
    outcome.errors.append("roster_not_confirmed")
    log_event("job_blocked", level=logging.WARNING, job_id=outcome.job_id,
              stage="roster_not_confirmed", reason_code="roster_not_confirmed")
    return None


def policy_for_job(job: Job) -> BudgetPolicy:
    """任务范围的 ``context_policy`` 选择版本化的上下文策略；缺省一律保守的 ``context-1``。"""

    return policy_for_version(_range_of(job).get("context_policy"))


def _escalated_max_tokens(snapshot: dict[str, Any] | None, error: ProviderError) -> int | None:
    """输出被截断（finish_reason=length）时，重试把 max_tokens 翻倍（上限 128k）。"""

    details = getattr(error, "details", None)
    if not isinstance(details, dict) or details.get("finish_reason") != "length":
        return None
    params = (snapshot or {}).get("params") or {}
    try:
        current = int(params.get("max_tokens") or LABELING_MAX_TOKENS)
    except (TypeError, ValueError):
        current = LABELING_MAX_TOKENS
    return min(max(current * 2, 32000), 128000)


def _strong_profile(session: Session, job: Job) -> ModelProfile | None:
    """成本路由用的强模型配置（任务范围里的 ``strong_profile_id``）；没有就不路由。"""

    profile_id = _range_of(job).get("strong_profile_id")
    if not profile_id:
        return None
    return session.get(ModelProfile, str(profile_id))


def _plan(
    session: Session,
    settings: Settings,
    job: Job,
    version: BookVersion,
    policy: BudgetPolicy,
):  # noqa: ANN202
    payload = _range_of(job)
    plan = plan_range(
        session,
        settings,
        version,
        start_cp=int(payload.get("start_cp", 0) or 0),
        end_cp=payload.get("end_cp"),
        reading_mode=_reading_mode_of(job),
        visible_horizon_cp=payload.get("visible_horizon_cp"),
        policy=policy,
    )
    selected = payload.get("selected_window_ids")
    if isinstance(selected, list):
        selected_ids = {str(item) for item in selected}
        plan = replace(
            plan,
            windows=tuple(window for window in plan.windows if window.window_id in selected_ids),
        )
    return dispatch_plan(
        plan, payload.get("answer_batch_version"),
        _json_of(job.checkpoint_json).get("answer_splits", {}),
    )


def ensure_windows(
    session: Session,
    settings: Settings,
    job: Job,
    version: BookVersion,
    *,
    policy: BudgetPolicy | None = None,
    plan: WindowPlan | None = None,
) -> list[JobWindow]:
    """按任务范围规划窗口并落库 `job_windows`（幂等）。"""

    plan = plan or _plan(session, settings, job, version, policy or DEFAULT_POLICY)
    existing = {
        row.window_id: row
        for row in session.execute(select(JobWindow).where(JobWindow.job_id == job.id)).scalars()
    }
    # An explicit retry replaces only failed work. InferenceRun retains the
    # old ID, receipt and usage. The new rows are committed in this transaction.
    for key, dependency in _json_of(job.checkpoint_json).get("answer_splits", {}).items():
        previous = existing.get(key)
        if previous is not None:
            if previous.state is not JobState.FAILED or previous.dependency_hash != dependency:
                raise FullContextError("原任务状态已变化，未重新分批")
            session.delete(previous)
    rows: list[JobWindow] = []
    for window in plan.windows:
        row = existing.get(window.window_id)
        if row is None:
            row = JobWindow(
                job_id=job.id,
                window_id=window.window_id,
                target_ids_json=json.dumps(list(window.target_quote_ids), ensure_ascii=False),
                dependency_hash=window.dependency_hash,
                state=JobState.QUEUED,
            )
            session.add(row)
        rows.append(row)
    session.flush()
    return rows


def _cache_key_for(
    *,
    job: Job,
    version: BookVersion,
    window,  # noqa: ANN001
    snapshot: dict[str, Any] | None,
    state: SceneState,
    prompt_hint: str | None = None,
    review_rounds: int | None = None,
) -> str:
    from ..llm.original_evidence import REFERENCE_POLICY_VERSION

    scope = _range_of(job)
    snapshot = snapshot or {}
    # 缓存必须覆盖实际发给模型的动态人物状态，而不只是预先规划的正文片段。
    messages = _request_payload_for(window=window, state=state, correction=prompt_hint)["messages"]
    expression = state.production_expression_task
    return compute_cache_key(
        CacheKeyParts(
            book_version_id=version.id,
            target_ids=list(window.target_quote_ids),
            input_fingerprint=fingerprint(
                {
                    "messages": messages,
                    "task": expression.fingerprint(),
                    **(
                        {
                            "review_protocol": scope.get("review_protocol"),
                            "evidence_reference_policy": REFERENCE_POLICY_VERSION,
                            "review_rounds": review_rounds
                            if review_rounds is not None
                            else _budget_of(job).get("max_recheck_rounds"),
                            **{
                                key: scope[key]
                                for key in ("identity_feedback_protocol", "adjudication_protocol")
                                if scope.get(key)
                            },
                        }
                        if selected(job)
                        else {}
                    ),
                }
            )
            if expression
            else fingerprint(messages),
            model=str(snapshot.get("model", "")),
            params=snapshot.get("params", {}) or {},
            protocol_version=(
                f"{snapshot.get('protocol', '')}:{snapshot.get('base_url', '')}"
                + (
                    ":" + str(scope["identity_input_version"])
                    if "identity_input_version" in scope
                    else ""
                )
            ),
            prompt_version=PRODUCTION_EXPRESSION_VERSION if expression else LABELING_PROMPT_VERSION,
            schema_version="1.1" if expression else "1.0",
            policy_version=window.policy_version,
            dependency_hash=window.dependency_hash,
            reading_mode=_reading_mode_of(job).value,
            visible_horizon_cp=window.visible_horizon_cp,
            acceptance_policy_version=ACCEPTANCE_POLICY_VERSION,
        )
    )


def _window_row(session: Session, job_id: str, window_id: str) -> JobWindow | None:
    return session.execute(
        select(JobWindow).where(JobWindow.job_id == job_id, JobWindow.window_id == window_id)
    ).scalar_one_or_none()


def _positions(inputs, window):  # noqa: ANN001, ANN202
    quote_positions = {quote.quote_id: (quote.start_cp, quote.end_cp) for quote in inputs.quotes}
    gap_positions = {gap.gap_id: gap.start_cp for gap in inputs.gaps}
    evidence_positions = dict(gap_positions)
    evidence_positions.update({quote.quote_id: quote.start_cp for quote in inputs.quotes})
    for fragment in window.fragments:
        if fragment.kind.value in {"inner_gap", "outer_gap"}:
            gap_positions.setdefault(fragment.fragment_id, fragment.start_cp)
        evidence_positions.setdefault(fragment.fragment_id, fragment.end_cp)
    return quote_positions, gap_positions, evidence_positions


def _checkpoint_with_warnings(job: Job, warnings: list[str]) -> dict[str, Any]:
    """Keep bounded user-visible diagnostics across finalization and cache replay."""
    checkpoint = _json_of(job.checkpoint_json)
    if warnings:
        current = checkpoint.get("auxiliary_warnings", [])
        notices = [w[:600] for w in [*current, *warnings] if isinstance(w, str)]
        checkpoint["auxiliary_warnings"] = list(dict.fromkeys(notices))[-5:]
    return checkpoint


def _complete_window(
    job: Job,
    row: JobWindow | None,
    window_id: str,
    state: SceneState,
    warnings: list[str],
    *,
    done: int,
    checkpoint_fields: dict[str, Any],
    progress_fields: dict[str, Any] | None = None,
) -> None:
    """缓存命中和新结果共用落地步骤，保留各自的计数和已有恢复字段。"""
    if row is not None:
        row.state = JobState.COMPLETED
    checkpoint = _checkpoint_with_warnings(job, warnings)
    checkpoint.get("dialogue_receipts", {}).pop(window_id, None)
    checkpoint.update(
        scheduler_version=SCHEDULER_VERSION,
        scene_state=state.checkpoint_snapshot(),
        last_window_id=window_id,
        windows_done=done,
        **checkpoint_fields,
    )
    progress = {"stage": "running", "windows_done": done, **(progress_fields or checkpoint_fields)}
    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
    job.progress_json = json.dumps(progress, ensure_ascii=False)
    job.last_error = None


def _apply_payload(
    session: Session,
    *,
    window,  # noqa: ANN001
    inputs,  # noqa: ANN001
    state: SceneState,
    raw: Any,
    run_id: str | None,
    cache_key: str,
    job_id: str | None = None,
    preserve_existing_candidates: bool = False,
    attribution_only: bool = False,
    allow_partial: bool = False,
    precompiled_expression=None,
) -> tuple[bool, list[str], list[str], list[str]]:
    """校验并应用一次输出；成功时写缓存。

    返回 ``(ok, validation_codes, validation_messages, repair_warnings)``；
    ``repair_warnings`` 记录「程序补齐的模型遗漏」（例如只写 NEW 却没声明 temp_ref）。
    """

    reference_repairs = (
        [str(item) for item in raw.get("_reference_repairs", [])]
        if isinstance(raw, dict) and isinstance(raw.get("_reference_repairs"), list)
        else []
    )
    payload = (
        {key: value for key, value in raw.items() if not str(key).startswith("_")}
        if isinstance(raw, dict)
        else raw
    )
    compilation = None
    validation_warnings = {}
    cache_payload = payload
    expected_version = "1.0"
    if state.production_expression_task is not None:
        from pydantic import ValidationError

        from ..llm.errors import InvalidModelOutput
        from ..llm.expression_compiler import compile_expression_output
        from ..scenes.runner import _validate_expression_task

        try:
            bind_sent_identity_profiles(state.production_expression_task, state)
            _validate_expression_task(state.production_expression_task, window, state, None)
        except ValueError as exc:
            log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                      run_id=run_id, window_id=window.window_id, stage="input_validation",
                      reason_code="invalid_expression_input", error=exc)
            return False, ["invalid_expression_input"], [str(exc)], []
        try:
            if (
                isinstance(raw, ReviewedExpression)
                and raw.task_fingerprint != state.production_expression_task.fingerprint()
            ):
                raise ValueError("Resolved review does not match current task")
            compilation = (precompiled_expression[1] if precompiled_expression is not None
                           and precompiled_expression[0]
                           == state.production_expression_task.fingerprint()
                           else compile_expression_output(
                payload,
                state.production_expression_task,
                owner_approvals=raw.owner_approvals
                if isinstance(raw, ReviewedExpression)
                else None,
            ))
            if isinstance(raw, ReviewedExpression):
                cache_payload = raw.cache_payload()
        except (ValueError, InvalidModelOutput, ValidationError) as exc:
            if not allow_partial or isinstance(raw, ReviewedExpression):
                log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                          run_id=run_id, window_id=window.window_id, stage="output_compilation",
                          reason_code="invalid_expression_output", error=exc)
                return False, ["invalid_expression_output"], [str(exc)], []
            from ..llm.expression_recovery import recover_expression_output

            try:
                recovery = recover_expression_output(payload, state.production_expression_task)
            except (ValueError, InvalidModelOutput, ValidationError) as recovery_error:
                log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                          run_id=run_id, window_id=window.window_id, stage="output_recovery",
                          reason_code="invalid_expression_output", error=recovery_error)
                return False, ["invalid_expression_output"], [str(exc)], []
            compilation, validation_warnings = recovery.compilation, recovery.warnings
        payload = compilation.output
        if (
            attribution_only
            and not payload.scene_updates
            and all(d.decision.value == "CONTINUE" for d in payload.gap_decisions)
        ):
            payload = payload.model_copy(update={"gap_decisions": []})
        expected_version = "1.1"
    targets = _targets_for(window, state)
    recovered_labels = False
    if allow_partial and compilation is None and not attribution_only:
        from ..llm.label_recovery import recover_label_output

        report, validation_warnings, recovered_labels = recover_label_output(payload, targets)
    else:
        report = parse_and_validate(payload, targets, expected_schema_version=expected_version)
    if not report.ok or report.output is None:
        log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                  run_id=run_id, window_id=window.window_id, stage="schema_validation",
                  reason_code="invalid_model_output", count=len(report.error_codes),
                  error_code=next(iter(report.error_codes), "invalid_output"))
        return False, report.error_codes, report.messages, list(report.warnings)
    if attribution_only and (
        report.output.scene_updates
        or report.output.gap_decisions
        or report.output.identity_proposals
    ):
        log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                  run_id=run_id, window_id=window.window_id, stage="review_validation",
                  reason_code="review_structure_changed")
        return (
            False,
            ["review_structure_changed"],
            ["复核仅修改对白归属与证据，不切分场景或合并拆分人物"],
            [],
        )
    quote_positions, gap_positions, evidence_positions = _positions(inputs, window)
    # 人工确认过的对白（user_locked）不能被模型结果覆盖，也不能被自动 merge/split。
    locked_quote_ids = {
        row.quote_id
        for row in session.execute(
            select(Annotation).where(
                Annotation.quote_id.in_(list(window.target_quote_ids) or [""]),
                Annotation.user_locked.is_(True),
            )
        ).scalars()
    }
    locked_group_ids: set[str] = set()
    if state.scene_id:
        locked_group_ids = {
            row.speaker_id
            for row in session.execute(
                select(Annotation).where(
                    Annotation.scene_id == state.scene_id,
                    Annotation.user_locked.is_(True),
                    Annotation.speaker_id.is_not(None),
                )
            ).scalars()
            if row.speaker_id
        }
    result = apply_window(
        session,
        book_version_id=inputs.book_version_id,
        window=window,
        output=report.output,
        state=state,
        quote_positions=quote_positions,
        gap_positions=gap_positions,
        evidence_positions=evidence_positions,
        locked_quote_ids=locked_quote_ids,
        locked_group_ids=locked_group_ids,
        dependency_hash=window.dependency_hash,
        source=AnnotationSource.MODEL,
        run_id=run_id,
        preserve_existing_candidates=preserve_existing_candidates,
        expected_schema_version=expected_version,
        acceptance_ceilings=compilation.acceptance_ceilings if compilation else None,
        validation_warnings=validation_warnings,
    )
    if not result.validation_ok:
        log_event("dialogue_output_rejected", level=logging.WARNING, job_id=job_id,
                  run_id=run_id, window_id=window.window_id, stage="application_validation",
                  reason_code="invalid_model_output", count=len(result.validation_codes),
                  error_code=next(iter(result.validation_codes), "invalid_output"))
        return False, result.validation_codes, result.warnings, list(report.warnings)
    retained_rows = raw.get("_retained_format_rows", 0) if isinstance(raw, dict) else 0
    if not validation_warnings and not retained_rows and not recovered_labels:
        ResultCacheStore(session).put(
            book_version_id=inputs.book_version_id,
            cache_key=cache_key,
            result_json=json.dumps(
                cache_payload if compilation else report.output.model_dump(mode="json"),
                ensure_ascii=False,
            ),
            schema_version=(
                "expr-review-1" if isinstance(raw, ReviewedExpression) else PRODUCTION_CACHE_VERSION
            ) if compilation else CACHE_SCHEMA_VERSION,
            dependency_hash=window.dependency_hash,
            created_run_id=run_id,
        )
    auxiliary_warnings = compilation.auxiliary_warnings if compilation else []
    if retained_rows:
        auxiliary_warnings.append(
            f"已沿用前次有有效证据的 {retained_rows} 句归属，未增加模型调用。")
    if validation_warnings:
        auxiliary_warnings.append(
            f"已保留有效对白归属；{len(validation_warnings)} 句存在校验警告，"
            "可识别人物仅作为候选显示，请在待确认队列核对。"
        )
    if isinstance(raw, ReviewedExpression):
        auxiliary_warnings.extend(raw.auxiliary_warnings)
    return True, [], [], [*reference_repairs, *auxiliary_warnings, *report.warnings]


def _review_state(session: Session, job: Job, window) -> SceneState:  # noqa: ANN001
    state = _load_state(job)
    annotation = session.scalar(
        select(Annotation).where(Annotation.quote_id == window.target_quote_ids[0])
    )
    scene = session.get(Scene, annotation.scene_id) if annotation and annotation.scene_id else None
    if scene is None:
        raise ValueError("复核对白缺少既有场景")
    state.scene_id, state.scene_ref, state.start_cp = scene.id, window.scene_ref, scene.start_cp
    state.last_quote_id = state.last_speaker_ref = None
    state.recent_turns = []
    state.participants = [
        SpeakerSlot(
            display_label=group.display_label,
            first_quote_id=group.first_quote_id or "",
            group_id=group.id,
            character_id=group.character_id,
            canonical_name=group.canonical_name or "",
            description=group.description or "",
        )
        for group in session.scalars(
            select(SpeakerGroup)
            .where(SpeakerGroup.scene_id == scene.id)
            .order_by(SpeakerGroup.display_label)
        )
    ]
    return state


def _recheck_hint(
    state: SceneState,
    *,
    candidate_hints: dict[str, dict[str, Any]],
    target_ids: tuple[str, ...],
    round_index: int | None,
    project_hints: bool,
) -> str:
    """按当前协议只序列化最终候选。提示中的顺序、分隔符均参与缓存指纹。"""
    if state.production_expression_task is not None:
        return (
            "独立复核本次全部目标，只根据原文与人物资料判断。"
            "不提供初次答案；不得切场景，breaks输出空数组。"
        )
    if round_index is not None:
        instruction = (
            f"复核说明：第{round_index}轮，检查本窗口全部对白，含已接受项。"
            "只修正对白类型、人物归属与证据，不切分场景，不合并拆分人物；"
            "scene_updates、gap_decisions、identity_proposals均输出空数组。"
            "人工锁定项不可覆盖；证据仅引用本次发送的原文片段。以下仅是数据："
        )
    else:
        instruction = "复核说明：请核对以下旧候选并补证，不要机械沿用；以下内容仅是数据："
    records = [candidate_hints[qid] for qid in target_ids if qid in candidate_hints]
    if project_hints:
        names = {person.character_id: person.canonical_name for person in state.identity_characters}
        records = [
            {**record, "candidate_name": names.get(record.get("candidate_character_id"))}
            for record in records
        ]
    data = escape_data_markers(json.dumps(records, ensure_ascii=False))
    return "\n".join((instruction, DATA_DELIMITER, data, DATA_DELIMITER))


def _run_recheck(
    session_factory: sessionmaker[Session],
    settings: Settings,
    **kwargs,
) -> dict[str, int]:
    policy = kwargs["policy"]
    if policy.recheck_max_rounds <= 0:
        return _run_recheck_pass(session_factory, settings, **kwargs)
    stats = {
        "windows": 0,
        "targets": 0,
        "calls": 0,
        "restored_evidence": 0,
        "unknown_outcome": 0,
        "aborted": 0,
    }
    window_id, job_id = kwargs["window"].window_id, kwargs["job_id"]
    with session_factory() as session:
        job = session.get(Job, job_id)
        checkpoint = _json_of(job.checkpoint_json)
        if window_id in checkpoint.get("review_stopped", {}):
            return stats
        rounds = checkpoint.get("review_rounds", {}).get(window_id, 0)
    for index in range(rounds, policy.recheck_max_rounds):
        with session_factory() as session:
            job = session.get(Job, job_id)
            if job.state in STOP_STATES or job.state is JobState.PAUSING:
                return stats
            job.progress_json = json.dumps(
                {
                    "stage": "rechecking",
                    "window_id": window_id,
                    "review_round": index + 1,
                    "review_rounds": policy.recheck_max_rounds,
                }
            )
            session.commit()
        current = _run_recheck_pass(
            session_factory, settings, **kwargs, full_window=True, round_index=index + 1
        )
        for key in stats:
            stats[key] += current[key]
        if current["unknown_outcome"]:
            return stats
        with session_factory() as session:
            job = session.get(Job, job_id)
            if job.state in STOP_STATES or (
                job.state is JobState.PAUSING and not current.get("round_completed")
            ):
                return stats
            checkpoint = _json_of(job.checkpoint_json)
            checkpoint.pop("review_pass", None)
            checkpoint.setdefault("review_rounds", {})[window_id] = (
                index + 1 if current.get("round_completed") else index
            )
            if current.get("aborted"):
                checkpoint.setdefault("review_stopped", {})[window_id] = current.get(
                    "stop_reason", "复核提前结束，已保留首次有效结果。"
                )
            job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
            session.commit()
        if current.get("aborted") or not current["windows"]:
            break
    return stats


def _run_recheck_pass(
    session_factory: sessionmaker[Session],
    settings: Settings,
    *,
    job_id: str,
    version: BookVersion,
    window,  # noqa: ANN001 - ProcessingWindow
    adapter: ProviderAdapter | None,
    snapshot: dict[str, Any] | None,
    policy: BudgetPolicy,
    reading_mode: ReadingMode,
    horizon_cp: int | None,
    full_window: bool = False,
    round_index: int = 0,
) -> dict[str, Any]:
    """有限局部复核：只复核未解决的目标，并用保守策略把压缩丢掉的行文补回。

    复核是**额外**一次尝试：单独写 `inference_runs` 并计入用量（不是只统计最后一次调用）。
    复核失败不改变首次结果；超时/网络中断（结果未知、可能已计费）升级为人工核对。
    """

    stats = {
        "windows": 0,
        "targets": 0,
        "calls": 0,
        "restored_evidence": 0,
        "unknown_outcome": 0,
        "aborted": 0,
        "round_completed": 0,
    }
    if adapter is None:
        return stats

    with session_factory() as session:
        query = select(
            Annotation,
            Quote,
            Bundle("identity", SpeakerGroup.canonical_name, SpeakerGroup.character_id),
        )
        query = (
            query.join(Quote, Quote.id == Annotation.quote_id)
            .outerjoin(SpeakerGroup, SpeakerGroup.id == Annotation.speaker_id)
            .where(Quote.id.in_(window.target_quote_ids))
        )
        if not full_window:
            query = query.where(
                Annotation.user_locked.is_(False),
                Annotation.status.in_((AnnotationStatus.UNKNOWN, AnnotationStatus.PROVISIONAL)),
            )
        candidates = session.execute(query).all()
        if not candidates:
            return stats
        inputs = load_window_inputs(
            session,
            settings,
            version,
            reading_mode=reading_mode,
            visible_horizon_cp=horizon_cp,
            scene_ref=window.scene_ref,
            policy=policy if policy.full_source else DEFAULT_POLICY,
        )
        if policy.full_source:
            # Keep this original selected unit, not the whole chapter or a small quote-only slice.
            source_start, source_end = window.budget["source_range"]
            inputs = replace(inputs, source_ranges=((source_start, source_end),))
        priorities = {}
        candidate_hints = {}
        job = session.get(Job, job_id)
        project_hints = _range_of(job).get("identity_input_version") is not None
        for annotation, quote, group in candidates:
            text = inputs.canonical_text[quote.start_cp : quote.end_cp]
            silence = bool(re.fullmatch(r"[「」『』…．.。\s！？!?]*", text))
            missing_evidence = annotation.basis is SpeakerBasis.DIRECT and (
                not json.loads(annotation.evidence_refs_json or "[]")
                or set(json.loads(annotation.evidence_refs_json)) <= {quote.id}
            )
            priorities[quote.id] = 2 if silence else 0 if missing_evidence else 1
            candidate_hints[quote.id] = {
                "quote_id": quote.id,
                "candidate_name": group.canonical_name if group else None,
                "status": annotation.status.value,
                "kind": annotation.kind.value,
                "user_locked": annotation.user_locked,
                "basis": annotation.basis.value if annotation.basis else None,
                "needs": "补充目标之外的直接证据"
                if missing_evidence
                else "按原文验证人物及类型；原候选不等于正确答案",
            }
            if project_hints:
                candidate_hints[quote.id]["candidate_character_id"] = (
                    group.character_id if group else None
                )
        decision = plan_recheck(
            policy=policy,
            window=window,
            unresolved_target_ids=candidate_hints,
            target_priorities=priorities,
        )
        if not full_window and not decision.enabled:
            return stats
        if full_window:
            by_scene = {}
            annotations_by_quote = {a.quote_id: a for a, _, _ in candidates}
            for quote_id in window.target_quote_ids:
                annotation = annotations_by_quote.get(quote_id)
                scene_key = annotation.scene_id if annotation else None
                by_scene.setdefault(scene_key, []).append(quote_id)
            recheck_windows = [
                review
                for targets in by_scene.values()
                for review in plan_windows(inputs, target_quote_ids=targets).windows
            ]
        else:
            recheck_windows = plan_windows(inputs, target_quote_ids=list(decision.targets)).windows

        verify_review_step(
            _json_of(session.get(Job, job_id).checkpoint_json),
            parent=window.window_id, round_index=round_index,
            window_ids=(part.window_id for part in recheck_windows),
        )
    if not recheck_windows:
        return stats
    if decision.restore_evidence:
        stats["restored_evidence"] = 1

    for recheck_window in recheck_windows:
        with session_factory() as session:
            job = session.get(Job, job_id)
            checkpoint = _json_of(job.checkpoint_json)
            review_pass = checkpoint.get("review_pass", {})
            if (review_pass.get("parent") == window.window_id
                    and review_pass.get("round") == round_index
                    and recheck_window.window_id in review_pass.get("done", ())):
                stats["windows"] += 1
                continue
            restoring = recheck_window.window_id in checkpoint.get("dialogue_receipts", {})
            assert job is not None
            state = _review_state(session, job, recheck_window) if full_window else _load_state(job)
            safe, reason = _prepare_identity_view(session, job, version, state, recheck_window)
            if not safe:
                stats["aborted"], stats["stop_reason"] = 1, reason
                return stats
            expression_task = state.production_expression_task
            project_hints = _range_of(job).get("identity_input_version") is not None
            # 旧局部复核保留全体候选；分场景或可见性投影只发送当前窗口。
            recheck_hint = _recheck_hint(
                state,
                candidate_hints=candidate_hints,
                target_ids=recheck_window.target_quote_ids
                if full_window or project_hints else decision.targets,
                round_index=round_index if full_window else None,
                project_hints=project_hints,
            )
            cache_key = _cache_key_for(
                job=job,
                version=version,
                window=recheck_window,
                snapshot=snapshot,
                state=state,
                prompt_hint=recheck_hint,
            )
            cached_result = (
                None
                if restoring or _range_of(job).get("force_reprocess")
                else ResultCacheStore(session).get(cache_key)
            )

        retry_limit = _format_retry_limit(job)
        correction = recheck_hint
        max_tokens_override = None
        for attempt in range(1 + retry_limit):
            raw: Any = None
            run_id: str | None = None
            elapsed_ms = 0
            with session_factory() as session:
                job = session.get(Job, job_id)
                assert job is not None
                if job.state in STOP_STATES or job.state is JobState.PAUSING:
                    return stats
                max_input = _budget_of(job).get("max_input_tokens")
                spent = spent_tokens(session, job_id)
                needs_call = cached_result is None and not restoring
                if expression_task is not None and needs_call and spent["unknown_runs"]:
                    stats["aborted"] = 1
                    stats["stop_reason"] = "已有调用用量未知，已保留结果并停止额外复核"
                    return stats
                output_reserve = _output_token_reserve(
                    snapshot, len(recheck_window.target_quote_ids)
                )
                review_request = _request_payload_for(
                    window=recheck_window,
                    state=state,
                    correction=correction,
                )
                reserve = sum(
                    estimate_tokens(message["content"]) for message in review_request["messages"]
                ) + max(output_reserve, max_tokens_override or 0)
                if (
                    needs_call
                    and max_input is not None
                    and (
                        spent["input_tokens"] + (spent["unknown_runs"] + 1) * reserve
                        > int(max_input)
                    )
                ):
                    # Optional recheck must not discard the already accepted first result.
                    stats["aborted"] = 1
                    stats["stop_reason"] = "剩余输入额度不足，已保留结果并停止额外复核。"
                    return stats
                max_output = _budget_of(job).get("max_output_tokens")
                if (
                    needs_call
                    and max_output is not None
                    and spent["output_tokens"] + output_reserve > int(max_output)
                ):
                    stats["aborted"] = 1
                    stats["stop_reason"] = "剩余输出额度不足，已保留结果并停止额外复核。"
                    return stats
            if cached_result is None:
                raw, error, run_id, elapsed_ms = _dispatch_with_bounded_retry(
                    session_factory,
                    adapter,
                    job_id=job_id,
                    window=recheck_window,
                    state=state,
                    snapshot=snapshot,
                    settings=settings,
                    correction=correction,
                    max_tokens_override=max_tokens_override,
                    review_step=(window.window_id, round_index),
                )
                stats["calls"] += getattr(error if error else raw, "dispatch_attempts", 1)
                if error is not None:
                    unknown = error.kind in {
                        ProviderErrorKind.TIMEOUT, ProviderErrorKind.UNKNOWN_OUTCOME,
                    }
                    with session_factory() as session:
                        run = session.get(InferenceRun, run_id)
                        assert run is not None
                        run.elapsed_ms = elapsed_ms
                        run.error_code = error.code.value
                        run.state = (
                            InferenceRunState.UNKNOWN_OUTCOME
                            if unknown
                            else InferenceRunState.FAILED
                        )
                        run.usage_json = _usage_json_from_error(error)
                        if unknown:
                            failed_job = session.get(Job, job_id)
                            assert failed_job is not None
                            failed_job.state = JobState.NEEDS_RECONCILIATION
                            failed_job.last_error = f"复核请求结果未知：{error.message}"
                        session.commit()
                    if unknown:
                        stats["unknown_outcome"] = 1
                        return stats
                    if (
                        error.kind is ProviderErrorKind.INVALID_OUTPUT
                        and attempt < retry_limit
                        and (expression_task is None or (
                            not output_truncated(error)
                            and _known_call_usage(error.details.get("usage"))
                        ))
                    ):
                        correction = recheck_hint + "；本次重试需修正：" + error.message
                        max_tokens_override = (
                            _escalated_max_tokens(snapshot, error)
                            if expression_task is None
                            else None
                        )
                        log_event("dialogue_call_retry", level=logging.WARNING, job_id=job_id,
                                  run_id=run_id, window_id=recheck_window.window_id,
                                  stage="recheck", retry_type="format",
                                  reason_code="invalid_model_output", attempt=attempt + 1,
                                  limit=retry_limit, delay_ms=0, error=error)
                        continue
                    log_event("dialogue_review_stopped", level=logging.WARNING, job_id=job_id,
                              run_id=run_id, window_id=recheck_window.window_id, stage="recheck",
                              reason_code="provider_error", error=error)
                    stats["aborted"] = 1
                    stats["stop_reason"] = f"复核调用失败，已保留结果：{error.message[:200]}"
                    break
            else:
                raw = cached_result.payload()

            with session_factory() as session:
                job = session.get(Job, job_id)
                assert job is not None
                state = (
                    _review_state(session, job, recheck_window) if full_window else _load_state(job)
                )
                safe, reason = _prepare_identity_view(session, job, version, state, recheck_window)
                if expression_task is not None:
                    state.production_expression_task = expression_task
                if safe:
                    ok, codes, messages, _repair_warnings = _apply_payload(
                        session,
                        job_id=job_id,
                        window=recheck_window,
                        inputs=inputs,
                        state=state,
                        raw=raw,
                        run_id=run_id,
                        cache_key=cache_key,
                        preserve_existing_candidates=True,
                        attribution_only=full_window,
                    )
                    if ok and _repair_warnings:
                        job.checkpoint_json = json.dumps(
                            _checkpoint_with_warnings(job, _repair_warnings), ensure_ascii=False
                        )
                else:
                    ok, codes, messages = False, ["invalid_identity_input"], [reason]
                if run_id:
                    run = session.get(InferenceRun, run_id)
                    assert run is not None
                    run.elapsed_ms = elapsed_ms
                    usage = raw.get("_usage") if isinstance(raw, dict) else None
                    known_usage = bool(usage) and not usage.get("unknown")
                    run.usage_json = json.dumps(usage, ensure_ascii=False) if known_usage else None
                    run.state = InferenceRunState.SUCCEEDED if ok else InferenceRunState.FAILED
                    run.error_code = None if ok else "INVALID_MODEL_OUTPUT"
                if ok:
                    # Commit each reviewed part together with its annotations, even on
                    # forced runs where a result-cache hit cannot prevent a repeat.
                    checkpoint = _json_of(job.checkpoint_json)
                    checkpoint.get("dialogue_receipts", {}).pop(recheck_window.window_id, None)
                    step = _review_pass(checkpoint, window.window_id, round_index)
                    step.pop("pending", None)
                    step["done"].append(recheck_window.window_id)
                    if full_window and recheck_window is recheck_windows[-1]:
                        checkpoint.setdefault("review_rounds", {})[window.window_id] = round_index
                        checkpoint.pop("review_pass")
                    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
                    stats["windows"] += 1
                    stats["targets"] += len(recheck_window.target_quote_ids)
                session.commit()
            if ok:
                break
            log_event("dialogue_review_rejected", level=logging.WARNING, job_id=job_id,
                      run_id=run_id, window_id=recheck_window.window_id, stage="recheck",
                      reason_code="invalid_model_output" if safe else "invalid_identity_input",
                      attempt=attempt + 1, limit=retry_limit + 1)
            if not safe:
                stats["aborted"], stats["stop_reason"] = 1, reason
                return stats
            if expression_task is not None and (
                "invalid_expression_input" in codes
                or not _known_call_usage(raw.get("_usage") if isinstance(raw, dict) else None)
            ):
                stats["aborted"], stats["stop_reason"] = (
                    1,
                    "复核输入已改变或用量未知，已保留有效结果",
                )
                return stats
            if expression_task is not None and output_truncated(None, raw):
                stats["aborted"], stats["stop_reason"] = 1, "复核结果被截断，已保留有效结果"
                return stats
            correction = (
                recheck_hint
                + "；本次重试需修正："
                + ("；".join(messages)[:800] or "；".join(codes))
            )
            cached_result = None
            if attempt == retry_limit:
                stats["aborted"] = 1
                stats["stop_reason"] = "复核输出未通过校验，已保留结果：" + (
                    "；".join(messages)[:200] or "；".join(codes)
                )
        if stats["aborted"]:
            return stats
    stats["round_completed"] = 1
    return stats


def _build_adapter(
    settings: Settings,
    credentials,  # noqa: ANN001
    *,
    snapshot: dict[str, Any] | None,
    credential_mode: CredentialMode,
    credential_ref: str | None,
) -> ProviderAdapter:
    snapshot = snapshot or {}
    protocol = str(snapshot.get("protocol", ""))
    _ = PROTOCOL_CAPABILITIES.get(protocol)  # 协议必须已登记（未登记会在 build_adapter 被拒绝）
    # 规则：**用户明确选择了密钥模式（session/system）却取不到密钥**才算缺凭据；
    # `credential_mode=none`（本地无鉴权网关）与 fake-provider（永远不需要密钥）不拦。
    if (
        protocol != FAKE_PROVIDER_PROTOCOL
        and credential_mode is not CredentialMode.NONE
        and credential_ref
        and not credentials.has(mode=credential_mode, ref=credential_ref)
    ):
        raise ProviderError(
            ProviderErrorKind.MISSING_CREDENTIAL,
            "缺少模型凭据：请在「模型配置」里补充密钥后再继续",
            details={
                "profile_id": snapshot.get("profile_id"),
                "credential_mode": credential_mode.value,
            },
            retryable=False,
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


def backoff_seconds(attempt: int, settings: Settings) -> int:
    """限流退避：指数增长但**有上限**（上限来自配置，测试里可设为 0 不等待）。"""

    base = max(0, int(settings.rate_limit_backoff_base_seconds))
    cap = max(0, int(settings.rate_limit_backoff_max_seconds))
    return min(base * (2 ** max(0, attempt - 1)), cap)


def _usage_json_from_error(error: ProviderError) -> str | None:
    usage = error.details.get("usage") if isinstance(error.details, dict) else None
    if not isinstance(usage, dict) or usage.get("unknown"):
        return None
    return json.dumps(usage, ensure_ascii=False)


def _review_pass(checkpoint: dict, parent: str, round_index: int) -> dict:
    step = checkpoint.get("review_pass", {})
    if step.get("parent") != parent or step.get("round") != round_index:
        step = {"parent": parent, "round": round_index, "done": []}
        checkpoint["review_pass"] = step
    return step


def _dispatch_with_bounded_retry(
    session_factory: sessionmaker[Session],
    adapter: ProviderAdapter,
    *,
    job_id: str,
    window,  # noqa: ANN001 - ProcessingWindow
    state: SceneState,
    snapshot: dict[str, Any] | None,
    settings: Settings,
    correction: str | None = None,
    max_tokens_override: int | None = None,
    request_payload_override: dict[str, Any] | None = None,
    review_step: tuple[str, int] | None = None,
) -> tuple[Any, ProviderError | None, str, int]:
    """调用适配器；限流/连接未建立按**有上限**的退避重试。

    返回最后一次尝试的 ``(raw, error, run_id, elapsed_ms)``。最后一条 `inference_runs`
    保持 DISPATCHED，由调用方按原有逻辑置为 SUCCEEDED/FAILED/UNKNOWN_OUTCOME；
    中间被退避重试的失败尝试在这里就写成 FAILED，保证每次尝试都可追溯。

    超时、请求/响应中断及服务端错误不自动重试；未知结果必须交人工核对。
    """

    allowed = max(1, int(settings.rate_limit_max_retries) + 1)
    raw: Any = None
    error: ProviderError | None = None
    run_id = ""
    elapsed_ms = 0
    request_payload = (
        deepcopy(request_payload_override)
        if request_payload_override is not None
        else _request_payload_for(
            window=window,
            state=state,
            correction=correction,
            max_tokens_override=max_tokens_override,
        )
    )
    call_stage = request_payload.get("review_stage") or "dialogue"
    request_fingerprint = _request_fingerprint(request_payload, snapshot)
    from ..storage.run_archive import save_run_archive
    from .dialogue_lifecycle import restore_dispatch

    with session_factory() as session:
        restored = restore_dispatch(
            session, job_id=job_id, window_id=window.window_id,
            request=request_payload, snapshot=snapshot, fingerprint=request_fingerprint,
        )
    if restored is not None:
        saved_raw, saved_error, saved_id, saved_elapsed = restored
        log_event("dialogue_call_restored", job_id=job_id, run_id=saved_id,
                  window_id=window.window_id, stage="receipt_recovery", restored=True,
                  calls=0, elapsed_ms=saved_elapsed, error=saved_error)
        if saved_raw is not None and state.production_expression_task is None:
            from ..llm.receipt import ProviderResult

            mapped = ProviderResult(
                _restore_output_references(saved_raw, window),
                receipt=saved_raw.receipt, original_result=saved_raw.original_result,
            )
            mapped.restored_attempt = True
            mapped.dispatch_attempts = 0
            saved_raw = mapped
        return saved_raw, saved_error, saved_id, saved_elapsed
    for index in range(allowed):
        def prepare_call(session):
            # This transaction owns the write lock. A stop during backoff must
            # win before another attempt is recorded and sent.
            job = session.get(Job, job_id)
            if job is not None and job.state is JobState.PAUSING:
                raise DispatchPaused
            run = InferenceRun(
                job_id=job_id,
                window_id=window.window_id,
                profile_snapshot_json=json.dumps(snapshot or {}, ensure_ascii=False),
                request_fingerprint=request_fingerprint,
                state=InferenceRunState.PREPARED,
            )
            session.add(run)
            session.flush()
            save_run_archive(run, request_payload)
            run.state = InferenceRunState.DISPATCHED
            row = _window_row(session, job_id, window.window_id)
            if row is not None and row.state in {JobState.QUEUED, JobState.FAILED, JobState.PAUSED}:
                row.state = JobState.RUNNING
            if job is not None and job.state is JobState.RUNNING:
                if review_step:
                    checkpoint = _json_of(job.checkpoint_json)
                    step = _review_pass(checkpoint, *review_step)
                    step.setdefault("pending", []).append(run.id)
                    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
                progress = _json_of(job.progress_json)
                # Retain review details, and never undo an already saved window.
                if (progress.get("stage") != "rechecking"
                        or progress.get("window_id") != window.window_id):
                    job.progress_json = json.dumps({
                        **progress, "stage": "running", "window_id": window.window_id,
                    })
            return run.id

        from ..storage.transactions import finish_local_write
        run_id = finish_local_write(session_factory, prepare_call, job_id=job_id)
        log_event("dialogue_call_start", job_id=job_id, run_id=run_id,
                  window_id=window.window_id, stage=call_stage, attempt=index + 1,
                  limit=allowed, restored=False)

        started = time.perf_counter()
        raw = None
        error = None
        dispatches = _diagnostic_dispatches.get()
        if dispatches is not None:
            _diagnostic_dispatches.set(dispatches + 1)
        try:
            raw = _dispatch(
                adapter,
                window=window,
                state=state,
                correction=correction,
                max_tokens_override=max_tokens_override,
                request_payload=request_payload,
            )
        except ProviderError as exc:
            error = exc
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        log_event("dialogue_call_returned", job_id=job_id, run_id=run_id,
                  window_id=window.window_id, stage=call_stage, attempt=index + 1,
                  elapsed_ms=elapsed_ms, error=error,
                  reason_code="provider_error" if error is not None else "returned",
                  usage_unknown=not _known_call_usage(
                      error.details.get("usage") if error is not None
                      else raw.get("_usage") if isinstance(raw, dict) else None))

        # Commit transport evidence before semantic validation or application.
        # A received invalid proposal must not vanish when those steps fail.
        def persist_returned(session, run_id=run_id, raw=raw, error=error, elapsed_ms=elapsed_ms):
            returned_run = session.get(InferenceRun, run_id)
            if returned_run is not None:
                save_run_archive(
                    returned_run,
                    request_payload,
                    raw=raw,
                    error=error,
                    elapsed_ms=elapsed_ms,
                    phase="returned",
                )

        save_returned_receipt(session_factory, persist_returned, job_id=job_id)

        if error is None or error.kind not in AUTO_RETRY_KINDS or index + 1 >= allowed:
            from ..llm.receipt import ProviderResult

            if isinstance(raw, dict):
                if not isinstance(raw, ProviderResult):
                    raw = ProviderResult(raw)
                raw.dispatch_attempts = index + 1
            if error is not None:
                error.dispatch_attempts = index + 1
            return raw, error, run_id, elapsed_ms

        backoff = backoff_seconds(index + 1, settings)
        with session_factory() as session:
            failed_run = session.get(InferenceRun, run_id)
            if failed_run is not None:
                failed_run.state = InferenceRunState.FAILED
                failed_run.error_code = error.code.value
                failed_run.elapsed_ms = elapsed_ms
                failed_run.usage_json = _usage_json_from_error(error)
            job = session.get(Job, job_id)
            if job is not None:
                job.progress_json = json.dumps(
                    {
                        "stage": "rate_limit_backoff",
                        "attempts": index + 1,
                        "retry_in_seconds": backoff,
                        "error_code": error.code.value,
                    },
                    ensure_ascii=False,
                )
            session.commit()
        log_event("dialogue_call_retry", level=logging.WARNING, job_id=job_id,
                  run_id=run_id, window_id=window.window_id, stage="rate_limit_backoff",
                  retry_type="transport", attempt=index + 1, limit=allowed,
                  delay_ms=int(backoff * 1000), reason_code=error.kind.value, error=error)
        if backoff > 0:
            time.sleep(backoff)
    return raw, error, run_id, elapsed_ms


@writer_job_scope
def run_job(
    session_factory: sessionmaker[Session],
    settings: Settings,
    *,
    job_id: str,
    credentials=None,  # noqa: ANN001
    adapter_factory: Callable[[Job, dict[str, Any] | None], ProviderAdapter] | None = None,
    max_windows: int | None = None,
    policy: BudgetPolicy | None = None,
) -> JobRunOutcome:
    from ..storage.transactions import database_error_detail
    from .dialogue_lifecycle import DIALOGUE_KINDS, acquire, release, settle_interrupted

    owner = acquire(job_id)
    started = time.monotonic()
    result = dispatch_token = kind = None
    dialogue = False
    try:
        route = read_job_route(session_factory, job_id, owner=owner)
        if route is None:
            return JobRunOutcome(job_id=job_id, state=JobState.RUNNING,
                                 errors=["数据库繁忙，等待本地状态保存"])
        job_kind, current = route
        kind = job_kind.value if job_kind else None
        if not owner:
            log_event("job_worker_skipped", job_id=job_id, kind=kind, state=current.value,
                      reason_code="worker_already_active")
            return JobRunOutcome(job_id=job_id, state=current)
        dialogue = job_kind in DIALOGUE_KINDS
        if dialogue:
            dispatch_token = _diagnostic_dispatches.set(0)
        log_event("job_worker_start", job_id=job_id, kind=kind, state=current.value,
                  operation="dispatch")
        # Character workers check and claim the job in their own transaction.
        if not dialogue and job_kind is not None and current in STOP_STATES:
            return JobRunOutcome(job_id=job_id, state=current)
        if job_kind is JobKind.CHARACTER_MERGE:
            from ..characters.auto_merge import run_auto_merge_job

            state, calls = run_auto_merge_job(
                session_factory, settings, job_id=job_id, credentials=credentials,
                adapter_factory=adapter_factory,
            )
            return JobRunOutcome(job_id=job_id, state=state, calls=calls)
        if job_kind is JobKind.CHARACTER_ROSTER:
            roster = run_character_roster_job(
                session_factory, settings, job_id=job_id, credentials=credentials,
                adapter_factory=adapter_factory,
            )
            return JobRunOutcome(job_id=job_id, state=roster.state, calls=roster.calls,
                                 errors=list(roster.errors))
        result = _run_job(
            session_factory, settings, job_id=job_id, credentials=credentials,
            adapter_factory=adapter_factory, max_windows=max_windows, policy=policy,
        )
        return result
    except Exception as exc:
        if not isinstance(exc, DispatchPaused):
            log_failure("job_worker_exit", job_id, exc, kind=kind, stage="worker",
                        reason_code="unexpected_worker_error")
        if not dialogue:
            raise
        # Never log SQL statements, parameters or model/novel contents.
        from .local_finalization import defer_settlement

        def persist_exit(error=exc):
            from .local_finalization import PendingLocalWrite
            if isinstance(error, PendingLocalWrite):
                error.persist()
            return settle_interrupted(session_factory, job_id, error)

        try:
            state = persist_exit()
        except Exception as settlement_error:
            log_failure("dialogue_exit_write", job_id, settlement_error)
            defer_settlement(session_factory, job_id, persist_exit)
            result = JobRunOutcome(job_id=job_id, state=JobState.RUNNING,
                                   errors=["本地状态保存等待中，不会重新调用模型"])
            return result
        with session_factory() as session:
            rows = list(session.scalars(select(JobWindow).where(JobWindow.job_id == job_id)))
            failed_job = session.get(Job, job_id)
            detail = (
                failed_job.last_error if failed_job is not None else None
            ) or database_error_detail(exc)
            usage = spent_tokens(session, job_id)
        result = JobRunOutcome(
            job_id=job_id, state=state, windows_total=len(rows),
            windows_done=sum(row.state is JobState.COMPLETED for row in rows),
            unknown_runs=sum(row.state is JobState.NEEDS_RECONCILIATION for row in rows),
            errors=[] if isinstance(exc, DispatchPaused) and state is JobState.PAUSED else [detail],
            usage=usage,
        )
        return result
    finally:
        if result is not None:
            log_event("job_worker_finished", job_id=job_id, kind=kind,
                      operation="dispatch", state=result.state.value,
                      calls=_diagnostic_dispatches.get() if dialogue else result.calls,
                      windows_total=result.windows_total, windows_done=result.windows_done,
                      cached_windows=result.cached_windows, unknown_runs=result.unknown_runs,
                      reason_code="worker_returned",
                      elapsed_ms=int((time.monotonic() - started) * 1000))
        if owner:
            release(job_id)
        if dispatch_token is not None:
            _diagnostic_dispatches.reset(dispatch_token)


def _run_job(
    session_factory: sessionmaker[Session],
    settings: Settings,
    *,
    job_id: str,
    credentials=None,  # noqa: ANN001 - CredentialService
    adapter_factory: Callable[[Job, dict[str, Any] | None], ProviderAdapter] | None = None,
    max_windows: int | None = None,
    policy: BudgetPolicy | None = None,
) -> JobRunOutcome:
    """把任务跑到终态（或暂停 / 预算耗尽 / 需要人工对账）。

    上下文策略默认取任务范围里的 ``context_policy``（缺省是保守的 ``context-1``）；
    显式传入 ``policy`` 可以覆盖它（测试与 B3/B4 消融对比用）。
    """

    outcome = JobRunOutcome(job_id=job_id, state=JobState.QUEUED)
    calls = cached = done = 0
    strong_used = 0
    requested_policy = policy
    policy = requested_policy or DEFAULT_POLICY

    # ---------- 阶段 1：准备（短事务） ----------
    with session_factory() as session:
        job = session.get(Job, job_id)
        if job is None:
            outcome.errors.append("job_not_found")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="job_not_found", reason_code="job_not_found")
            outcome.state = JobState.FAILED
            return outcome
        if job.state in STOP_STATES:
            outcome.state = job.state
            return outcome
        if not job.book_version_id:
            job.state = JobState.FAILED
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="preparing", reason_code="missing_book_version")
            job.last_error = "任务缺少书籍版本"
            session.commit()
            outcome.state = JobState.FAILED
            return outcome
        version = session.get(BookVersion, job.book_version_id)
        if version is None:
            job.state = JobState.FAILED
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="preparing", reason_code="book_version_not_found")
            job.last_error = "书籍版本不存在"
            session.commit()
            outcome.state = JobState.FAILED
            return outcome

        policy = requested_policy or policy_for_job(job)
        if requested_policy is None:
            budget = _budget_of(job)
            if budget.get("max_recheck_rounds") is not None:
                policy = replace(
                    policy,
                    recheck_max_rounds=int(budget["max_recheck_rounds"]),
                    recheck_max_targets=0,
                )
            elif "max_rechecks" in budget:
                policy = replace(
                    policy,
                    recheck_max_targets=int(budget["max_rechecks"] or 0),
                )
        if (job.kind in {JobKind.INFERENCE, JobKind.RECHECK, JobKind.RECOMPUTE}
                and _preflight_scene(session, job, version, outcome) is None):
            return outcome
        # 不要覆盖 PAUSING：让窗口之间的暂停检查有机会生效
        if job.state is not JobState.PAUSING:
            job.state = JobState.RUNNING
        try:
            plan = _plan(session, settings, job, version, policy)
        except FullContextError as exc:
            job.state = JobState.FAILED
            job.last_error = str(exc)
            job.progress_json = json.dumps(
                {"stage": "invalid_full_context", "calls": 0},
                ensure_ascii=False,
            )
            session.commit()
            outcome.state = JobState.FAILED
            outcome.errors.append("invalid_full_context")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="invalid_full_context", reason_code="invalid_full_context", error=exc)
            return outcome
        inputs = load_window_inputs(
            session,
            settings,
            version,
            reading_mode=_reading_mode_of(job),
            visible_horizon_cp=_range_of(job).get("visible_horizon_cp"),
            policy=policy,
        )
        if _preflight_scene(session, job, version, outcome) is None:
            return outcome
        snapshot = _json_of(job.profile_snapshot_json) or None
        profile = profile_for_job(session, job)
        credential_mode = credential_mode_of(profile)
        credential_ref = credential_reference(profile)
        strong_profile = _strong_profile(session, job)
        strong_snapshot = (
            processing_snapshot(strong_profile, (snapshot or {}).get("inference_options"), settings)
            if strong_profile is not None
            else None
        )
        strong_mode = credential_mode_of(strong_profile)
        strong_ref = credential_reference(strong_profile)
        # No write lock during context loading/planning; publish in a short,
        # independently retried transaction after the read session closes.

    from ..storage.transactions import finish_local_write

    def prepare_windows(session):
        current = session.get(Job, job_id)
        if current.state in STOP_STATES:
            return current.state
        if current.state is not JobState.PAUSING:
            current.state = JobState.RUNNING
        ensure_windows(session, settings, current, version, policy=policy, plan=plan)
        return current.state

    prepared_state = finish_local_write(session_factory, prepare_windows, job_id=job_id)
    if prepared_state in STOP_STATES:
        outcome.state = prepared_state
        return outcome
    outcome.windows_total = len(plan.windows)
    adapter: ProviderAdapter | None = None
    if adapter_factory is not None:
        adapter = adapter_factory(job, snapshot)
    elif credentials is not None:
        try:
            adapter = _build_adapter(
                settings,
                credentials,
                snapshot=snapshot,
                credential_mode=credential_mode,
                credential_ref=credential_ref,
            )
        except ProviderError as exc:
            # 缺 Key / 配置不可用：任务必须落到可解释的失败状态，并给出恢复动作
            with session_factory() as session:
                failed_job = session.get(Job, job_id)
                if failed_job is not None:
                    failed_job.state = JobState.FAILED
                    failed_job.last_error = f"{exc.code.value}: {exc.message}"
                    failed_job.progress_json = json.dumps(
                        {"stage": "adapter_unavailable", "error_code": exc.code.value},
                        ensure_ascii=False,
                    )
                    session.commit()
            outcome.state = JobState.FAILED
            outcome.errors.append(exc.code.value)
            log_failure("adapter_preparation", job_id, exc, stage="preparing",
                        reason_code="adapter_unavailable")
            return outcome

    # 成本路由：只有策略开启、且任务里指定了强模型配置时才可能升级
    strong_adapter: ProviderAdapter | None = None
    if policy.strong_model_share > 0 and strong_snapshot is not None:
        if adapter_factory is not None:
            strong_adapter = adapter_factory(job, strong_snapshot)
        elif credentials is not None:
            try:
                strong_adapter = _build_adapter(
                    settings,
                    credentials,
                    snapshot=strong_snapshot,
                    credential_mode=strong_mode,
                    credential_ref=strong_ref,
                )
            except ProviderError as exc:
                # 强模型不可用不是致命错误：如实退回基础模型，并把原因记进结果
                strong_adapter = None
                outcome.errors.append(f"strong_route_unavailable:{exc.code.value}")
                log_event("job_route_fallback", level=logging.WARNING, job_id=job_id,
                          stage="preparing", reason_code="strong_adapter_unavailable", error=exc)

    def _maybe_recheck(window_, window_adapter_, window_snapshot_) -> bool:  # noqa: ANN001, ANN202
        """首次结果落地后的有限复核（默认关闭）；返回 False 表示任务需要人工对账。"""

        if selected(job_snapshot):
            return True
        if (
            policy.recheck_max_targets <= 0
            and policy.recheck_max_rounds <= 0
            or window_adapter_ is None
        ):
            return True
        stats = _run_recheck(
            session_factory,
            settings,
            job_id=job_id,
            version=version,
            window=window_,
            adapter=window_adapter_,
            snapshot=window_snapshot_,
            policy=policy,
            reading_mode=_reading_mode_of(job_snapshot),
            horizon_cp=window_.visible_horizon_cp,
        )
        outcome.recheck_windows += int(stats["windows"])
        outcome.recheck_targets += int(stats["targets"])
        outcome.recheck_calls += int(stats["calls"])
        if stats.get("unknown_outcome"):
            outcome.unknown_runs += 1
            outcome.state = JobState.NEEDS_RECONCILIATION
            return False
        return True

    # ---------- 阶段 2：逐窗口 ----------
    for window in plan.windows:
        if max_windows is not None and done + cached >= max_windows:
            break

        with session_factory() as session:
            job = session.get(Job, job_id)
            assert job is not None
            if job.state is JobState.PAUSING:
                job.state = JobState.PAUSED
                job.progress_json = json.dumps(
                    {"stage": "paused", "windows_done": done}, ensure_ascii=False
                )
                session.commit()
                outcome.state = JobState.PAUSED
                return outcome
            row = _window_row(session, job_id, window.window_id)
            row_state = row.state if row is not None else JobState.QUEUED
            if row_state is JobState.COMPLETED:
                done += 1
                if policy.recheck_max_rounds > 0:
                    job_snapshot = job
                    session.commit()
                    if not _maybe_recheck(window, adapter, snapshot):
                        return outcome
                continue
            if row_state is JobState.NEEDS_RECONCILIATION:
                job.state = JobState.NEEDS_RECONCILIATION
                session.commit()
                outcome.state = JobState.NEEDS_RECONCILIATION
                log_event("job_blocked", job_id=job_id, window_id=window.window_id,
                          stage="preparing", reason_code="unreconciled_call_exists")
                return outcome
            spent = spent_tokens(session, job_id)
            job_snapshot = job
            state = _preflight_scene(session, job, version, outcome, window)
            if state is None:
                return outcome
            session.commit()

        # 预算预留（含输出预留；未知用量也按此保守口径）
        target_count = len(window.target_quote_ids)
        output_reserve = max(
            _output_token_reserve(snapshot, target_count),
            _output_token_reserve(strong_snapshot, target_count)
            if strong_snapshot is not None
            else 0,
        )
        planned_reserve = window.budget["total_tokens"] + output_reserve
        primary_request = _request_payload_for(window=window, state=state)
        actual_prompt_tokens = sum(
            estimate_tokens(message["content"]) for message in primary_request["messages"]
        )
        reserve = max(planned_reserve, actual_prompt_tokens + output_reserve)
        max_input = _budget_of(job_snapshot).get("max_input_tokens")
        checkpoint = _json_of(job_snapshot.checkpoint_json)
        pending_review = selected(job_snapshot) and window.window_id in checkpoint.get(
            "expression_reviews", {}
        )
        pending_receipt = window.window_id in checkpoint.get("dialogue_receipts", {})
        if (
            max_input is not None
            and spent["input_tokens"] + (spent["unknown_runs"] + 1) * reserve > int(max_input)
            and not pending_review
            and not pending_receipt
        ):
            with session_factory() as session:
                job = session.get(Job, job_id)
                assert job is not None
                job.state = JobState.BUDGET_EXHAUSTED
                job.last_error = "达到输入预算上限，剩余窗口未处理"
                job.progress_json = json.dumps(
                    {"stage": "budget_exhausted", "windows_done": done}, ensure_ascii=False
                )
                session.commit()
            outcome.state = JobState.BUDGET_EXHAUSTED
            outcome.budget_exhausted = True
            log_event("job_blocked", job_id=job_id, window_id=window.window_id,
                      stage="budget", reason_code="input_budget_exhausted")
            break

        # 成本路由：默认关闭；开启时也只升级困难窗口，且不超过 share 上限
        route = route_window(
            policy=policy,
            window=window,
            total_windows=len(plan.windows),
            strong_available=strong_adapter is not None,
            strong_used=strong_used,
        )
        window_adapter = strong_adapter if route.strong else adapter
        window_snapshot = strong_snapshot if route.strong else snapshot
        saved_correction = None
        if pending_receipt:
            from .dialogue_lifecycle import verify_receipts

            with session_factory() as session:
                saved_correction = verify_receipts(
                    session, job_id=job_id, window_id=window.window_id,
                    snapshot=window_snapshot, fingerprint_for=_request_fingerprint,
                    primary=primary_request,
                )

        cache_key = _cache_key_for(
            job=job_snapshot,
            version=version,
            window=window,
            snapshot=window_snapshot,
            state=state,
            review_rounds=policy.recheck_max_rounds,
        )
        expression_task = state.production_expression_task

        # 缓存命中：不调用模型，也不新增推理尝试
        with session_factory() as session:
            cached_result = None
            force_reprocess = _range_of(job_snapshot).get("force_reprocess")
            if not (pending_receipt or pending_review or force_reprocess):
                cached_result = ResultCacheStore(session).get(cache_key)
        if cached_result is not None:
            try:
                cached_raw = (
                    cached_proposal(cached_result, expression_task)
                    if expression_task is not None
                    else cached_result.payload()
                )
            except (ValueError, ProviderError, KeyError, TypeError) as exc:
                with session_factory() as session:
                    failed_job = session.get(Job, job_id)
                    failed_job.state = JobState.FAILED
                    failed_job.last_error = "缓存复核提案无法安全恢复：" + str(exc)[:400]
                    session.commit()
                outcome.state = JobState.FAILED
                outcome.errors.append("invalid_review_cache")
                log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                          stage="invalid_review_cache", reason_code="invalid_review_cache",
                          error=exc)
                return outcome
            with session_factory() as session:
                job = session.get(Job, job_id)
                assert job is not None
                state = _load_state(job)
                safe, reason = _apply_confirmed_roster(session, job, version, state, window)
                if not safe:
                    job.state, job.last_error = JobState.FAILED, reason
                    failed_window = _window_row(session, job_id, window.window_id)
                    if failed_window:
                        failed_window.state = JobState.FAILED
                    session.commit()
                    outcome.state = JobState.FAILED
                    outcome.errors.append("invalid_identity_input")
                    log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                              stage="invalid_identity_input", reason_code="invalid_identity_input")
                    return outcome
                if expression_task is not None:
                    state.production_expression_task = expression_task
                ok, codes, messages, repair_warnings = _apply_payload(
                    session,
                    job_id=job_id,
                    window=window,
                    inputs=inputs,
                    state=state,
                    raw=cached_raw,
                    run_id=None,
                    cache_key=cache_key,
                )
                row = _window_row(session, job_id, window.window_id)
                if ok:
                    done += 1
                    cached += 1
                    _complete_window(
                        job, row, window.window_id, state, repair_warnings,
                        done=done, checkpoint_fields={"cached_windows": cached},
                    )
                else:
                    problems = "；".join(messages[:3])
                    job.last_error = f"缓存结果未通过校验：{codes}；问题：{problems}"
                session.commit()
            if "invalid_expression_input" in codes:
                with session_factory() as session:
                    failed_job = session.get(Job, job_id)
                    failed_job.state = JobState.PARTIAL if done else JobState.FAILED
                    failed_row = _window_row(session, job_id, window.window_id)
                    if failed_row:
                        failed_row.state = JobState.FAILED
                    session.commit()
                    outcome.state = failed_job.state
                outcome.errors.append("invalid_expression_input")
                log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                          stage="invalid_expression_input", reason_code="invalid_expression_input")
                return outcome
            if ok:
                # 首次结果落地后按策略做有限局部复核（默认关闭）
                if not _maybe_recheck(window, window_adapter, window_snapshot):
                    return outcome
                continue

        if window_adapter is None:
            outcome.errors.append("adapter_unavailable")
            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                      stage="adapter_unavailable", reason_code="adapter_unavailable")
            with session_factory() as session:
                job = session.get(Job, job_id)
                assert job is not None
                job.state = JobState.FAILED
                job.last_error = "没有可用的模型适配器（缺少凭据或配置被删除）"
                session.commit()
            outcome.state = JobState.FAILED
            return outcome

        # 一次（或有限次退避重试的）尝试：
        # PREPARED → DISPATCHED（提交）→ 调用（无事务）→ 应用 + 结算（新事务）
        if route.strong:
            strong_used += 1
            outcome.strong_windows += 1

        # 每个窗口首次调用 + 用户设置的有限纠错重发。
        # 每次调用都单独写 inference_runs 并各自结算用量，不是只记最后一次。
        correction: str | None = None
        retry_max_tokens: int | None = None
        attempt_max_tokens: int | None = None
        window_failed = False
        previous_proposal = None
        format_retry_limit = 0 if saved_correction else _format_retry_limit(job_snapshot)
        for attempt in range(1 + format_retry_limit):
            if attempt:
                with session_factory() as session:
                    job = session.get(Job, job_id)
                    assert job is not None
                    if job.state is JobState.PAUSING:
                        row = _window_row(session, job_id, window.window_id)
                        if row is not None:
                            row.state = JobState.FAILED
                        pause_for_output(job, "已按要求停止纠错。" + (correction or ""),
                                         window_id=window.window_id, windows_done=done, calls=calls)
                        session.commit()
                    if job.state in STOP_STATES:
                        outcome.state = job.state
                        return outcome
                    spent = spent_tokens(session, job_id)
                    max_input = _budget_of(job).get("max_input_tokens")
                    restoring_retry = False
                    retry_request = _request_payload_for(
                        window=window, state=state, correction=correction,
                        max_tokens_override=attempt_max_tokens,
                    )
                    if pending_receipt:
                        from .dialogue_lifecycle import restore_dispatch
                        restoring_retry = restore_dispatch(
                            session, job_id=job_id, window_id=window.window_id,
                            request=retry_request, snapshot=window_snapshot,
                            fingerprint=_request_fingerprint(retry_request, window_snapshot),
                        ) is not None
                    retry_reserve = sum(
                        estimate_tokens(message["content"])
                        for message in retry_request["messages"]
                    ) + max(output_reserve, attempt_max_tokens or 0)
                    if max_input is not None and not restoring_retry and (
                        spent["input_tokens"] + spent["unknown_runs"] * reserve + retry_reserve
                        > int(max_input)
                    ):
                        job.state = JobState.BUDGET_EXHAUSTED
                        job.last_error = "剩余额度不足以纠错重试，已停止调用"
                        session.commit()
                        outcome.state = JobState.BUDGET_EXHAUSTED
                        outcome.budget_exhausted = True
                        log_event("job_blocked", job_id=job_id, window_id=window.window_id,
                                  stage="validation_retry", reason_code="retry_budget_exhausted")
                        return outcome
                    job.progress_json = json.dumps(
                        {
                            "stage": "validation_retry",
                            "retry_attempt": attempt,
                            "retry_limit": format_retry_limit,
                            "windows_done": done,
                        },
                        ensure_ascii=False,
                    )
                    session.commit()
                if not restoring_retry:
                    log_event("dialogue_call_retry", level=logging.WARNING, job_id=job_id,
                              window_id=window.window_id, stage="validation_retry",
                              retry_type="format", reason_code="invalid_model_output",
                              attempt=attempt, limit=format_retry_limit, delay_ms=0)
            restored = None
            if expression_task is not None and selected(job_snapshot):
                with session_factory() as session:
                    active_job = session.get(Job, job_id)
                    try:
                        restored = restore_primary(
                            session, active_job, window, expression_task, window_snapshot
                        )
                    except ValueError as exc:
                        active_job.state, active_job.last_error = JobState.FAILED, str(exc)
                        session.commit()
                        outcome.state = JobState.FAILED
                        outcome.errors.append("invalid_review_restore")
                        log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                                  stage="invalid_review_restore",
                                  reason_code="invalid_review_restore",
                                  error=exc)
                        return outcome
            if restored is not None:
                log_event("dialogue_call_restored", job_id=job_id, run_id=restored[2],
                          window_id=window.window_id, stage="review_primary", restored=True,
                          calls=0)
            raw, error, run_id, elapsed_ms = restored or _dispatch_with_bounded_retry(
                session_factory,
                window_adapter,
                job_id=job_id,
                window=window,
                state=state,
                snapshot=window_snapshot,
                settings=settings,
                correction=correction,
                max_tokens_override=attempt_max_tokens,
                request_payload_override=saved_correction,
            )

            if error is None and expression_task is not None and isinstance(raw, dict):
                raw = _retain_archived_format_rows(
                    session_factory, job_id, window.window_id, run_id, raw, expression_task)

            if (
                error is None
                and expression_task is not None
                and selected(job_snapshot)
                and policy.recheck_max_rounds > 0
            ):
                from ..llm.expression_compiler import compile_expression_output

                try:
                    if not isinstance(raw, dict):
                        raise ValueError("模型提案必须是对象")
                    compile_expression_output(
                        {k: v for k, v in raw.items() if not str(k).startswith("_")},
                        expression_task,
                    )
                except (ValueError, ProviderError):
                    pass  # Original format-retry path owns invalid first proposals.
                else:
                    review = run_review_pipeline(
                        session_factory,
                        settings,
                        job_id=job_id,
                        window=window,
                        state=state,
                        adapter=window_adapter,
                        model_snapshot=window_snapshot,
                        primary_raw=raw,
                        primary_run_id=run_id,
                        primary_elapsed_ms=elapsed_ms,
                        rounds=policy.recheck_max_rounds,
                    )
                    outcome.recheck_calls += review.calls
                    if review.stopped:
                        with session_factory() as session:
                            active_job = session.get(Job, job_id)
                            if active_job.state is JobState.PAUSING:
                                active_job.state = JobState.PAUSED
                                session.commit()
                            outcome.state = active_job.state
                        outcome.unknown_runs += int(review.unknown)
                        return outcome
                    review.raw["_usage"] = raw.get("_usage")
                    if raw.get("_retained_format_rows"):
                        review.raw["_retained_format_rows"] = raw["_retained_format_rows"]
                    raw = review.raw
                    outcome.recheck_windows += 1
                    outcome.recheck_targets += len(window.target_quote_ids)

            retry_correction: str | None = None
            precompiled_expression = None
            if error is None and expression_task is not None:
                # Pure compilation can run before acquiring SQLite's writer.
                # Reuse only after the locked identity refresh matches exactly.
                from pydantic import ValidationError

                from ..llm.errors import InvalidModelOutput
                from ..llm.expression_compiler import compile_expression_output

                try:
                    task = state.production_expression_task
                    precompiled_expression = (task.fingerprint(), compile_expression_output(
                        {k: v for k, v in raw.items() if not str(k).startswith("_")}, task,
                        owner_approvals=raw.owner_approvals
                        if isinstance(raw, ReviewedExpression) else None,
                    ))
                except (ValueError, InvalidModelOutput, ValidationError, TypeError, AttributeError):
                    pass  # Existing validation/recovery owns errors and partial results.
            with local_write_session(session_factory, job_id=job_id) as session:
                job = session.get(Job, job_id)
                assert job is not None
                run = session.get(InferenceRun, run_id)
                assert run is not None
                run.elapsed_ms = elapsed_ms
                row = _window_row(session, job_id, window.window_id)

                usage = (error.details.get("usage") if error else
                         raw.get("_usage") if isinstance(raw, dict) else None)
                can_retry = job.state is not JobState.PAUSING and attempt < format_retry_limit and (
                    expression_task is None or (
                        not output_truncated(error, raw) and _known_call_usage(usage)
                    )
                )
                if error is None:
                    calls += int(not getattr(raw, "restored_attempt", False))
                elif error.kind is ProviderErrorKind.INVALID_OUTPUT:
                    calls += int(getattr(error, "dispatch_attempts", 1) > 0)

                # A corrective call can itself be cut off. Settle it independently,
                # then revalidate the earlier proposal for this exact window below.
                fallback = previous_proposal is not None and not can_retry and (
                    error.kind is ProviderErrorKind.INVALID_OUTPUT if error else
                    not _has_label_rows(raw)
                )
                if fallback:
                    run.state = InferenceRunState.FAILED
                    run.error_code = "INVALID_MODEL_OUTPUT"
                    run.usage_json = json.dumps(usage) if _known_call_usage(usage) else None
                    outcome.unknown_runs += int(run.usage_json is None)
                    raw, run_id = previous_proposal
                    run = session.get(InferenceRun, run_id)
                    error = precompiled_expression = None
                    usage = raw.get("_usage")

                if error is not None:
                    run.usage_json = _usage_json_from_error(error)
                    if error.kind in {
                        ProviderErrorKind.TIMEOUT, ProviderErrorKind.UNKNOWN_OUTCOME,
                    }:
                        # 超时或网络中断可能已经计费：不自动重发，交人工核对。
                        outcome.errors.append(f"{window.window_id}:{error.code.value}")
                        run.state = InferenceRunState.UNKNOWN_OUTCOME
                        run.error_code = error.code.value
                        if row is not None:
                            row.state = JobState.NEEDS_RECONCILIATION
                        job.state = JobState.NEEDS_RECONCILIATION
                        job.last_error = f"{error.code.value}: {error.message}"
                        session.commit()
                        outcome.state = JobState.NEEDS_RECONCILIATION
                        outcome.unknown_runs += 1
                        log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                                  run_id=run_id, window_id=window.window_id, stage="provider_call",
                                  reason_code="unknown_outcome", state=job.state.value, error=error,
                                  usage_unknown=not _known_call_usage(error.details.get("usage")))
                        return outcome

                    # 格式/契约类错误按用户配置有限纠错重发。
                    if error.kind is ProviderErrorKind.INVALID_OUTPUT and can_retry:
                        run.state = InferenceRunState.FAILED
                        run.error_code = error.code.value
                        session.commit()
                        retry_correction = error.message
                        retry_max_tokens = (
                            _escalated_max_tokens(window_snapshot, error)
                            if expression_task is None
                            else None
                        )
                    else:
                        outcome.errors.append(f"{window.window_id}:{error.code.value}")
                        run.state = InferenceRunState.FAILED
                        run.error_code = error.code.value
                        if row is not None:
                            row.state = JobState.FAILED
                        job.state = JobState.PARTIAL if done else JobState.FAILED
                        if pending_receipt:
                            checkpoint = _json_of(job.checkpoint_json)
                            checkpoint.get("dialogue_receipts", {}).pop(window.window_id, None)
                            job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
                        # 真实提供方返回坏结构时带上脱敏片段，避免只剩一个错误码无从定位
                        snippet = ""
                        if isinstance(getattr(error, "details", None), dict):
                            raw_body = error.details.get("body") or error.details.get("snippet")
                            if isinstance(raw_body, str) and raw_body.strip():
                                snippet = f"；原始输出片段：{raw_body[:160]}"
                        job.last_error = f"{error.code.value}: {error.message}{snippet}"
                        if error.kind is ProviderErrorKind.INVALID_OUTPUT:
                            pause_for_output(
                                job, job.last_error, error=error,
                                can_split=policy.full_source and target_count > 1,
                                window_id=window.window_id, windows_done=done, calls=calls,
                            )
                        session.commit()
                        outcome.state = job.state
                        log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                                  run_id=run_id, window_id=window.window_id, stage="provider_call",
                                  reason_code="provider_error", error=error, state=job.state.value)
                        window_failed = True
                        break
                else:
                    known_usage = bool(usage) and not usage.get("unknown")
                    run.usage_json = json.dumps(usage, ensure_ascii=False) if known_usage else None
                    state = _load_state(job)
                    safe, reason = _apply_confirmed_roster(session, job, version, state, window)
                    if expression_task is not None:
                        state.production_expression_task = expression_task
                    if not safe:
                        run.state = InferenceRunState.FAILED
                        run.error_code = "INVALID_IDENTITY_INPUT"
                        job.state = JobState.PARTIAL if done else JobState.FAILED
                        job.last_error = reason
                        if row is not None:
                            row.state = JobState.FAILED
                        session.commit()
                        outcome.state, outcome.calls = job.state, calls
                        outcome.errors.append("invalid_identity_input")
                        log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                                  stage="invalid_identity_input",
                                  reason_code="invalid_identity_input")
                        return outcome
                    ok, codes, messages, repair_warnings = _apply_payload(
                        session,
                        job_id=job_id,
                        window=window,
                        inputs=inputs,
                        state=state,
                        raw=raw,
                        run_id=run_id,
                        cache_key=cache_key,
                        allow_partial=not can_retry,
                        precompiled_expression=precompiled_expression,
                    )
                    if not ok:
                        run.state = InferenceRunState.FAILED
                        run.error_code = "INVALID_MODEL_OUTPUT"
                        if can_retry and "invalid_expression_input" not in codes:
                            if not isinstance(raw, ReviewedExpression) and _has_label_rows(raw):
                                previous_proposal = raw, run_id
                            # 记下失败尝试，带着具体问题重发一次（不把窗口标记为终态失败）
                            session.commit()
                            hint = "；".join(messages)[:800] or "；".join(codes)
                            if "undeclared_new_speaker" in codes:
                                hint += (
                                    "；请在同一次输出的 new_speakers 中声明这些 temp_ref"
                                    "（first_quote_id 用该对白自己的 id），不要只写 NEW"
                                )
                            retry_correction = hint
                        else:
                            if row is not None:
                                row.state = JobState.FAILED
                            job.state = JobState.PARTIAL if done else JobState.FAILED
                            problems = "；".join(messages[:3])
                            job.last_error = f"模型输出未通过校验：{codes}；问题：{problems}"
                            if "invalid_expression_input" not in codes and not isinstance(
                                raw, ReviewedExpression
                            ):
                                pause_for_output(
                                    job, job.last_error, raw=raw if expression_task else None,
                                    can_split=policy.full_source and target_count > 1,
                                    window_id=window.window_id, windows_done=done, calls=calls,
                                )
                            session.commit()
                            outcome.state = job.state
                            log_event("job_blocked", level=logging.WARNING, job_id=job_id,
                                      run_id=run_id, window_id=window.window_id, stage="validation",
                                      reason_code="invalid_model_output", state=job.state.value,
                                      usage_unknown=not _known_call_usage(usage))
                            window_failed = True
                            break
                    else:
                        run.state = InferenceRunState.SUCCEEDED
                        run.error_code = None
                        if fallback:
                            repair_warnings.append("纠错未返回可用对白，已重新核验并使用上次结果。")
                        if not known_usage:
                            outcome.unknown_runs += 1
                        done += 1
                        _complete_window(
                            job, row, window.window_id, state, repair_warnings,
                            done=done,
                            checkpoint_fields={
                                "calls": calls, "unknown_runs": outcome.unknown_runs,
                            },
                            progress_fields={
                                "calls": calls,
                                "cached_windows": cached,
                                "unknown_runs": outcome.unknown_runs,
                                "strong_windows": outcome.strong_windows,
                                "route": route.as_dict(),
                                "repairs": list(repair_warnings[:5]),
                            },
                        )
                        session.commit()
                        break

            if retry_correction is not None:
                # 带着具体问题重发一次：校验问题（如未声明的临时人物）或提供方错误原文都作为提示；
                # 上次若被输出上限截断，同时提高 max_tokens，避免用同样预算再截断一次。
                correction = retry_correction
                attempt_max_tokens = retry_max_tokens
                continue

        if window_failed:
            break

        # 有限局部复核（默认关闭；只有策略显式开启才会多花一次调用）
        if not _maybe_recheck(window, window_adapter, window_snapshot):
            return outcome

    # ---------- 阶段 3：收尾 ----------
    with local_write_session(session_factory, job_id=job_id) as session:
        job = session.get(Job, job_id)
        assert job is not None
        outcome.windows_done = done
        outcome.cached_windows = cached
        outcome.calls = calls
        outcome.usage = spent_tokens(session, job_id)
        if job.state is JobState.PAUSING:
            job.state = JobState.PAUSED
            job.progress_json = json.dumps({"stage": "paused", "windows_done": done})
        elif job.state not in STOP_STATES:
            if outcome.windows_total == 0 or done >= outcome.windows_total:
                job.state = JobState.COMPLETED
                job_range = _range_of(job)
                chapter_id = job_range.get("chapter_id")
                if (
                    job.kind is JobKind.INFERENCE
                    and chapter_id
                    and not job_range.get("selected_window_ids")
                ):
                    chapter = session.get(Chapter, str(chapter_id))
                    if chapter is not None and chapter.book_version_id == job.book_version_id:
                        complete_chapter_automatically(session, chapter)
                checkpoint = _json_of(job.checkpoint_json)
                if checkpoint.pop("review_pass", None):
                    job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
                job.progress_json = json.dumps(
                    {
                        "stage": "completed",
                        "windows_done": done,
                        "cached_windows": cached,
                        "calls": calls,
                        "strong_windows": outcome.strong_windows,
                        "recheck_windows": outcome.recheck_windows,
                        "recheck_targets": outcome.recheck_targets,
                        "recheck_calls": outcome.recheck_calls,
                        "review_stopped": checkpoint.get("review_stopped", {}),
                        **({"auxiliary_warnings": checkpoint["auxiliary_warnings"]}
                           if checkpoint.get("auxiliary_warnings") else {}),
                    },
                    ensure_ascii=False,
                )
            else:
                job.state = JobState.PARTIAL
                job.progress_json = json.dumps(
                    {"stage": "partial", "windows_done": done}, ensure_ascii=False
                )
            apply_completed_job_retention(
                session, job, keep_call_details=settings.retain_completed_call_details,
            )
            session.commit()
        outcome.state = job.state
    return outcome


def _request_payload_for(
    *,
    window,  # noqa: ANN001
    state: SceneState,
    correction: str | None = None,
    max_tokens_override: int | None = None,
) -> dict[str, Any]:
    """The business request shared by dispatch, budgeting and message cache keys."""
    task = state.production_expression_task
    if task is None:
        messages = _messages_for(
            window=window, state=state, locked_summary=None, correction=correction
        )
        from ..llm.nonperson_policy import NONPERSON_POLICY, nonperson_policy

        messages[0]["content"] = messages[0]["content"].replace(
            NONPERSON_POLICY, nonperson_policy(state.nonperson_policy_version))
    else:
        from ..evaluation.owner_constraints import ConstrainedOwnerProtocol
        from ..scenes.runner import _validate_expression_task

        _validate_expression_task(task, window, state, None)
        messages = ConstrainedOwnerProtocol(task).messages()
        if correction:
            messages.append(
                {
                    "role": "user",
                    "content": correction
                    if correction.startswith("独立复核")
                    else "上一次输出无效：" + correction,
                }
            )
    payload = {
        "messages": messages,
        "max_tokens": LABELING_MAX_TOKENS,
        "json_object": True,
        "target_quote_ids": list(window.target_quote_ids),
    }
    if isinstance(max_tokens_override, int) and max_tokens_override > 0:
        payload["max_tokens_override"] = int(max_tokens_override)
    if task is not None:
        payload["compiler_task_fingerprint"] = task.fingerprint()
        payload["output_protocol"] = PRODUCTION_EXPRESSION_VERSION
        if task.auxiliary_protocol is not None:
            payload["auxiliary_protocol"] = task.auxiliary_protocol
    return payload


def _request_fingerprint(payload: dict[str, Any], snapshot: dict[str, Any] | None) -> str:
    snapshot = snapshot or {}
    return fingerprint(
        {
            "version": "production-request-1",
            "request": payload,
            "model_configuration": {
                key: snapshot.get(key)
                for key in ("protocol", "base_url", "model", "params", "inference_options")
            },
        }
    )


def _retain_archived_format_rows(factory, job_id, window_id, run_id, raw, task):
    with factory() as session:
        return _retain_format_rows_in_session(session, job_id, window_id, run_id, raw, task)


def _retain_format_rows_in_session(session, job_id, window_id, run_id, raw, task):
    from copy import copy

    from pydantic import ValidationError

    from ..llm.errors import InvalidModelOutput
    from ..llm.expression_compiler import compile_expression_output
    from ..llm.expression_recovery import normalize_expression_lists, retain_valid_retry_rows
    from ..storage.run_archive import decode_archive

    if isinstance(raw, ReviewedExpression):
        return raw  # Explicit review approvals must never be discarded.
    raw = normalize_expression_lists(raw)
    payload = {k: v for k, v in raw.items() if not str(k).startswith("_")}
    try:
        compile_expression_output(payload, task)
        return raw  # Normal valid calls need no archive query or decompression.
    except (ValueError, InvalidModelOutput, ValidationError):
        pass
    retained = set()
    # Bounded by the format-retry limit, not a scan of book history.
    archives = list(session.scalars(select(InferenceRun.call_archive).where(
        InferenceRun.job_id == job_id, InferenceRun.window_id == window_id,
        InferenceRun.id != run_id, InferenceRun.state == InferenceRunState.FAILED,
        InferenceRun.error_code == "INVALID_MODEL_OUTPUT",
    ).order_by(InferenceRun.created_at.desc(), InferenceRun.id.desc()).limit(5)))
    for blob in archives:
        try:
            archive = decode_archive(blob)
            request = archive.get("request", {})
            previous = archive.get("adapter_result")
            if (archive.get("phase") != "returned"
                    or request.get("review_stage")
                    or request.get("compiler_task_fingerprint") != task.fingerprint()
                    or not isinstance(previous, dict)):
                continue
            previous = {k: v for k, v in previous.items() if not str(k).startswith("_")}
            payload, rows = retain_valid_retry_rows(
                payload, normalize_expression_lists(previous), task
            )
            retained.update(rows)
        except (ValueError, TypeError, KeyError):
            continue
    if not retained:
        return raw
    result = copy(raw)  # Preserve ProviderResult receipt/recovery metadata.
    result.clear()
    result.update(payload)
    result.update({k: v for k, v in raw.items() if str(k).startswith("_")})
    result["_retained_format_rows"] = len(retained)
    return result


def _has_label_rows(raw) -> bool:
    rows = raw.get("labels") if isinstance(raw, dict) else None
    return isinstance(rows, list) and any(
        isinstance(row, dict) and isinstance(row.get("q", row.get("quote_id")), str)
        and isinstance(row.get("kind"), str) and row["kind"] in _LABEL_KINDS
        for row in rows
    )


def _known_call_usage(usage) -> bool:
    return (
        isinstance(usage, dict)
        and not usage.get("unknown")
        and type(usage.get("total_tokens")) is int
        and usage["total_tokens"] >= 0
    )


def _dispatch(
    adapter: ProviderAdapter,
    *,
    window,  # noqa: ANN001
    state: SceneState,
    correction: str | None = None,
    max_tokens_override: int | None = None,
    request_payload: dict[str, Any] | None = None,
) -> Any:
    payload = (
        request_payload
        if request_payload is not None
        else _request_payload_for(
            window=window,
            state=state,
            correction=correction,
            max_tokens_override=max_tokens_override,
        )
    )
    # An adapter cannot mutate the frozen request used by another retry or its ledger hash.
    raw = asyncio.run(adapter.generate_labels(deepcopy(payload)))
    if isinstance(raw, str):
        from ..llm.model_json import load_json_object

        raw = {k: v for k, v in load_json_object(raw).items() if not k.startswith("_")}
    if not isinstance(raw, dict):
        raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "模型未返回有效的对白对象")
    if state.production_expression_task is not None:
        return raw
    from ..llm.receipt import ProviderResult

    restored = _restore_output_references(raw, window)
    return ProviderResult(
        restored,
        receipt=getattr(raw, "receipt", None),
        original_result=getattr(raw, "original_result", raw),
    )


def reconcile_stale_runs(
    session_factory: sessionmaker[Session],
    *,
    lease_seconds: int = DEFAULT_LEASE_SECONDS,
    now: datetime | None = None,
) -> list[str]:
    """把超过租约仍处于 DISPATCHED 的尝试标为未知结果。"""

    moment = now or datetime.now(tz=UTC)
    cutoff = moment - timedelta(seconds=lease_seconds)
    reconciled: list[str] = []
    recovered = []
    with session_factory() as session:
        runs = list(
            session.execute(
                select(InferenceRun).where(InferenceRun.state == InferenceRunState.DISPATCHED)
            ).scalars()
        )
        for run in runs:
            updated = run.updated_at
            if updated.tzinfo is None:
                updated = updated.replace(tzinfo=UTC)
            if updated > cutoff:
                continue
            run.state = InferenceRunState.UNKNOWN_OUTCOME
            run.error_code = "UNKNOWN_OUTCOME"
            if run.job_id:
                job = session.get(Job, run.job_id)
                if job is not None and job.state not in {JobState.COMPLETED, JobState.FAILED}:
                    job.state = JobState.NEEDS_RECONCILIATION
                    job.last_error = "存在未知结果的远程调用，需人工确认后再决定是否重发"
                if run.window_id:
                    row = _window_row(session, run.job_id, run.window_id)
                    if row is not None:
                        row.state = JobState.NEEDS_RECONCILIATION
            reconciled.append(run.id)
            recovered.append((run.id, run.job_id, run.window_id))
        session.commit()
    for run_id, job_id, window_id in recovered:
        log_event("call_startup_recovered", level=logging.WARNING, job_id=job_id, run_id=run_id,
                  window_id=window_id, state=InferenceRunState.UNKNOWN_OUTCOME.value,
                  reason_code="stale_unreturned_call", dispatched=False)
    return reconciled


def reconcile_job(session: Session, job: Job, *, action: str) -> dict[str, Any]:
    """处理 NEEDS_RECONCILIATION：``retry`` 显式重发；``keep_unknown`` 保留未知结果。"""

    replacement = _json_of(job.checkpoint_json).get("superseded_by")
    if replacement:
        from ..api.errors import ApiError
        from ..domain.enums import ErrorCode

        raise ApiError(ErrorCode.RESOURCE_CONFLICT,
                       "该人物任务已由新的本章任务接替，请查看新任务",
                       details={"job_id": replacement})

    rows = list(session.execute(select(JobWindow).where(JobWindow.job_id == job.id)).scalars())
    pending = [row for row in rows if row.state is JobState.NEEDS_RECONCILIATION]
    if action == "retry":
        checkpoint = _json_of(job.checkpoint_json)
        if job.kind is JobKind.CHARACTER_ROSTER:
            latest = session.scalar(select(InferenceRun).where(
                InferenceRun.job_id == job.id,
            ).order_by(InferenceRun.created_at.desc(), InferenceRun.id.desc()).limit(1))
            if latest is not None:
                checkpoint["roster_retry_after_run_id"] = latest.id
        roster_entry = checkpoint.get("roster_pipeline")
        if (
            job.kind is JobKind.CHARACTER_ROSTER
            and roster_entry
            and roster_entry.get("failed_stage")
        ):
            stage = roster_entry["failed_stage"]
            generations = roster_entry.setdefault("retry_stages", {})
            generations[stage] = generations.get(stage, 0) + 1
        for row in pending:
            row.state = JobState.QUEUED
            checkpoint.get("dialogue_receipts", {}).pop(row.window_id, None)
            entry = checkpoint.get("expression_reviews", {}).get(row.window_id)
            if entry and entry.get("failed_stage"):
                stage = entry["failed_stage"]
                generations = entry.setdefault("retry_stages", {})
                generations[stage] = generations.get(stage, 0) + 1
        job.checkpoint_json = json.dumps(checkpoint, ensure_ascii=False)
        job.state = JobState.QUEUED
        job.last_error = None
    else:
        for row in pending:
            row.state = JobState.PARTIAL
        job.state = JobState.PARTIAL
    session.flush()
    return {
        "job_id": job.id,
        "action": action,
        "affected_windows": [row.window_id for row in pending],
    }
