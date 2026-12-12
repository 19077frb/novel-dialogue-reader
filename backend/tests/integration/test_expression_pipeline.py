"""Actual opt-in Jobs, authored text, isolated database; no remote calls."""

import json
from copy import deepcopy

import pytest
from sqlalchemy import delete, select

from fixtures.expressions import StageAdapter, prepare
from fixtures.jobs import run_with_adapter
from ndr.domain.enums import (
    AnnotationSource,
    AnnotationStatus,
    InferenceRunState,
    JobState,
    QuoteKind,
)
from ndr.jobs.scheduler import reconcile_job, run_job
from ndr.llm.errors import ProviderError, ProviderErrorKind
from ndr.llm.expression_review import ADJUDICATION_VERSION
from ndr.llm.receipt import ProviderResult
from ndr.storage.models import (
    Annotation,
    BookCharacter,
    InferenceRun,
    Job,
    JobWindow,
    Quote,
    ResultCache,
    ReviewItem,
    SpeakerGroup,
)
from ndr.storage.transactions import transaction


@pytest.mark.parametrize("shape", ["singleton", "extra_null", "missing", "no_evidence"])
def test_primary_singletons_and_missing_rows_preserve_valid_proof(fake_provider_client, shape):
    client = fake_provider_client
    client.app.state.settings.retain_completed_call_details = True
    partial = shape in {"missing", "no_evidence"}
    create, factory = prepare(client, all_quotes=partial)
    job = create("single-or-missing")
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        stored.budget_json = json.dumps({"max_recheck_rounds": 0, "max_format_retries": 1})

    class Mixed(StageAdapter):
        async def generate_labels(self, request):
            result = await super().generate_labels(request)
            first = result["labels"][0]
            if shape == "no_evidence":
                first.update(basis="response_link", evidence=[])
            else:
                first["evidence"] = first["evidence"][0]
                result["labels"] = first if shape == "singleton" else [first, None]
            if partial:
                result["_usage"] = {"unknown": True}
            return result

    adapter = Mixed(["林舟"])
    outcome = run_with_adapter(client, job["id"], adapter)
    assert outcome.state is JobState.COMPLETED and len(adapter.calls) == 1
    with factory() as session:
        from ndr.storage.run_archive import decode_archive

        rows = list(session.scalars(select(Annotation)))
        assert len(rows) == (2 if partial else 1)
        assert sum(row.status is AnnotationStatus.ACCEPTED for row in rows) == 1
        run = session.scalar(select(InferenceRun))
        original = decode_archive(run.call_archive)["adapter_result"]["labels"]
        if shape == "no_evidence":
            assert original[0]["evidence"] == []
            assert sum(row.status is AnnotationStatus.PROVISIONAL for row in rows) == 1
        elif shape == "singleton":
            assert isinstance(original["evidence"], str)
        else:
            assert original[-1] is None and isinstance(original[0]["evidence"], str)
        if partial:
            assert run.usage_json is None
            assert session.scalar(select(ResultCache)) is None
            assert session.scalar(select(ReviewItem)).reason.value == "MODEL_OUTPUT_WARNING"


def test_pause_during_invalid_answer_finishes_locally_before_resuming(fake_provider_client):
    from ndr.jobs.resumption import admit_job_resume

    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True)
    job = create("pause-before-retry")
    with transaction(factory) as session:
        session.get(Job, job["id"]).budget_json = json.dumps({
            "max_recheck_rounds": 0, "max_format_retries": 1,
        })

    class PauseDuringCall(StageAdapter):
        async def generate_labels(self, request):
            output = await super().generate_labels(request)
            output["labels"][0] = None
            with transaction(factory) as session:
                session.get(Job, job["id"]).state = JobState.PAUSING
            return output

    adapter = PauseDuringCall(["林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.PAUSED and len(adapter.calls) == 1
    with transaction(factory) as session:
        assert session.scalar(select(JobWindow)).state is JobState.COMPLETED
        assert session.scalar(select(ReviewItem)).reason.value == "MODEL_OUTPUT_WARNING"
        assert admit_job_resume(session, client.app.state.settings, session.get(Job, job["id"]))
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and len(adapter.calls) == 1


@pytest.mark.parametrize("failure", ["truncated", "empty", "null", "bad_row", "timeout"])
def test_broken_retry_does_not_erase_the_last_usable_proposal(fake_provider_client, failure):
    client = fake_provider_client
    client.app.state.settings.retain_completed_call_details = True
    create, factory = prepare(client, all_quotes=True)
    job = create("broken-retry")
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        stored.budget_json = json.dumps({"max_recheck_rounds": 0, "max_format_retries": 1})

    class BrokenRetry(StageAdapter):
        async def generate_labels(self, request):
            result = await super().generate_labels(request)
            if len(self.calls) == 1:
                result["labels"][0]["evidence"] = ["UNSENT"]
            elif failure == "empty":
                result["labels"] = []
            elif failure == "null":
                result["labels"] = [None]
            elif failure == "bad_row":
                result["labels"] = [{"q": "Q1", "kind": []}]
            else:
                kind = (ProviderErrorKind.TIMEOUT if failure == "timeout"
                        else ProviderErrorKind.INVALID_OUTPUT)
                raise ProviderError(kind, failure, details={"usage": result["_usage"]})
            return result

    adapter = BrokenRetry(["林舟"])
    outcome = run_with_adapter(client, job["id"], adapter)
    assert len(adapter.calls) == 2
    with factory() as session:
        if failure == "timeout":
            assert outcome.state is JobState.NEEDS_RECONCILIATION
            assert session.scalar(select(Annotation)) is None
            return
        assert outcome.state is JobState.COMPLETED and outcome.calls == 2
        runs = list(session.scalars(select(InferenceRun).order_by(InferenceRun.created_at)))
        first, last = runs
        assert first.state is InferenceRunState.SUCCEEDED and first.error_code is None
        assert last.state is InferenceRunState.FAILED and last.error_code == "INVALID_MODEL_OUTPUT"
        assert sum(json.loads(run.usage_json)["total_tokens"] for run in runs) == 60
        assert {row.status for row in session.scalars(select(Annotation))} == {
            AnnotationStatus.ACCEPTED, AnnotationStatus.PROVISIONAL,
        }
        assert session.scalar(select(ResultCache)) is None
        assert "上次结果" in session.get(Job, job["id"]).checkpoint_json


def test_format_retry_retains_archived_valid_rows_and_charges_each_call(fake_provider_client):
    client = fake_provider_client
    client.app.state.settings.retain_completed_call_details = True
    create, factory = prepare(client, all_quotes=True, context_policy="context-chapter-3")
    job = create("retain-valid-format-rows")
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        scope = json.loads(stored.range_json)
        scope.pop("review_protocol")
        stored.range_json = json.dumps(scope)
        stored.budget_json = json.dumps({"max_recheck_rounds": 0, "max_format_retries": 1})

    class ChangingErrorAdapter(StageAdapter):
        async def generate_labels(self, request):
            output = await super().generate_labels(request)
            output["labels"][0 if len(self.calls) == 1 else 1]["evidence"] = ["UNSENT"]
            return output

    adapter = ChangingErrorAdapter(["林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and len(adapter.calls) == 2
    with factory() as session:
        annotations = list(session.scalars(select(Annotation)))
        assert len(annotations) == 2
        assert all(a.status is AnnotationStatus.ACCEPTED for a in annotations)
        assert session.scalar(select(ReviewItem)) is None
        assert session.scalar(select(ResultCache)) is None
        runs = list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"])))
        assert sum(json.loads(r.usage_json)["total_tokens"] for r in runs) == 60
        assert "沿用前次" in session.get(Job, job["id"]).checkpoint_json
        # Recovery uses original immutable archives, not a changed provider receipt.
        from ndr.storage.run_archive import decode_archive

        assert decode_archive(runs[1].call_archive)["adapter_result"]["labels"][1]["evidence"] == ["UNSENT"]


@pytest.mark.parametrize("rounds", [0, 1])
def test_window_is_running_during_initial_dispatch_and_review(fake_provider_client, rounds):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create(f"live-state-{rounds}")
    with transaction(factory) as session:
        row = session.get(Job, job["id"])
        budget = json.loads(row.budget_json)
        row.budget_json = json.dumps({**budget, "max_recheck_rounds": rounds})

    class ObservingAdapter(StageAdapter):
        async def generate_labels(self, payload):
            with factory() as session:
                current = session.get(Job, job["id"])
                window = session.scalar(select(JobWindow).where(JobWindow.job_id == job["id"]))
                assert current.state is JobState.RUNNING
                assert window.state is JobState.RUNNING
                progress = json.loads(current.progress_json)
                assert progress["window_id"] == window.window_id
                assert progress["stage"] == ("rechecking" if self.calls else "running")
                if self.calls:
                    assert progress["review_stage"] == "review:1"
            return await super().generate_labels(payload)

    adapter = ObservingAdapter(["林舟", "林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 1 + rounds
    with factory() as session:
        assert session.scalar(select(JobWindow).where(JobWindow.job_id == job["id"])).state is JobState.COMPLETED


@pytest.mark.parametrize("retries", [0, 1])
def test_primary_blank_evidence_retry_is_targeted_counted_and_strict(fake_provider_client, retries):
    client = fake_provider_client
    create, factory = prepare(
        client,
        all_quotes=True,
        context_policy="context-chapter-2",
        text="第一章\n林舟说：「早上好。」 「你好。」\n顾宁点头。",
    )
    job = create("blank-evidence-format-retry")
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        settings = json.loads(stored.range_json)
        settings.pop("review_protocol")
        stored.range_json = json.dumps(settings)
        stored.budget_json = json.dumps(
            {"max_recheck_rounds": 0, "max_format_retries": retries}
        )

    class BlankEvidenceAdapter(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if len(self.calls) == 1:
                view = json.loads(payload["messages"][1]["content"])
                boundaries = [row["boundary_ref"] for row in view["context"] if "boundary_ref" in row]
                assert boundaries, view["context"]
                boundary = boundaries[0]
                result["labels"][0]["evidence"] = [boundary]
            return result

    adapter = BlankEvidenceAdapter(["林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 1 + retries
    if retries:
        initial, corrected = (row["payload"]["messages"] for row in adapter.calls)
        assert initial[:2] == corrected[:2]
        diagnostic = corrected[-1]["content"]
        assert "Q1.evidence=B" in diagnostic
        assert "不可按Q编号计算G编号" in diagnostic
    with factory() as session:
        runs = list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"])))
        assert len(runs) == 1 + retries
        assert sum(json.loads(run.usage_json)["total_tokens"] for run in runs) == 30 * (1 + retries)
        assert sum(run.state is InferenceRunState.FAILED for run in runs) == retries
        assert len(list(session.scalars(select(Annotation)))) == 2
        if not retries:
            annotations = list(session.scalars(select(Annotation)))
            assert sum(row.status is AnnotationStatus.PROVISIONAL for row in annotations) == 1
            assert sum(row.status is AnnotationStatus.ACCEPTED for row in annotations) == 1
            warning = session.scalar(select(ReviewItem))
            assert warning.reason.value == "MODEL_OUTPUT_WARNING"
            assert session.scalar(select(ResultCache)) is None


def test_final_recovery_survives_refresh_and_valid_retry_resolves_warning(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True, context_policy="context-chapter-2")
    job = create("persist-local-warning")
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        stored.budget_json = json.dumps({"max_recheck_rounds": 1, "max_format_retries": 1})

    class AlwaysBadOne(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            result["labels"][0]["evidence"] = ["UNSENT"]
            return result

    adapter = AlwaysBadOne(["林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED
    assert len(adapter.calls) == 2  # Format correction, no invalid-primary independent review.
    with factory() as session:
        warning = session.scalar(select(ReviewItem))
        assert warning.reason.value == "MODEL_OUTPUT_WARNING"
        warning_id = warning.id
        assert session.scalar(select(ResultCache)) is None
        runs = list(session.scalars(select(InferenceRun)))
        assert sum(json.loads(run.usage_json)["total_tokens"] for run in runs) == 60
        checkpoint = json.loads(session.get(Job, job["id"]).checkpoint_json)
        assert "校验警告" in str(checkpoint["auxiliary_warnings"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED
    assert len(adapter.calls) == 2
    valid = StageAdapter(["林舟"])
    repair = create("replace-local-warning")
    result = run_with_adapter(client, repair["id"], valid)
    assert result.state is JobState.COMPLETED, result.errors
    with factory() as session:
        assert session.get(ReviewItem, warning_id).queue_status.value == "RESOLVED"
        assert all(row.status is AnnotationStatus.ACCEPTED for row in session.scalars(select(Annotation)))


def test_recovered_candidate_does_not_replace_manually_locked_dialogue(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True, context_policy="context-chapter-2")
    seed = create("seed-locked-warning")
    adapter = StageAdapter(["林舟"])
    result = run_with_adapter(client, seed["id"], adapter)
    assert result.state is JobState.COMPLETED
    with transaction(factory) as session:
        first = session.scalar(select(Annotation).join(Quote).order_by(Quote.start_cp))
        first.user_locked, first.status = True, AnnotationStatus.USER_CONFIRMED
        quote_id, speaker_id = first.quote_id, first.speaker_id
        session.execute(delete(ResultCache))
    job = create("keep-locked-warning")
    with transaction(factory) as session:
        session.get(Job, job["id"]).budget_json = json.dumps(
            {"max_recheck_rounds": 0, "max_format_retries": 0}
        )

    class BadLocked(StageAdapter):
        async def generate_labels(self, payload):
            raw = await super().generate_labels(payload)
            raw["labels"][0]["evidence"] = ["UNSENT"]
            return raw

    bad = BadLocked(["许晴"])
    result = run_with_adapter(client, job["id"], bad)
    assert result.state is JobState.COMPLETED
    with factory() as session:
        locked = session.scalar(select(Annotation).where(Annotation.quote_id == quote_id))
        assert locked.user_locked and locked.status is AnnotationStatus.USER_CONFIRMED
        assert locked.speaker_id == speaker_id
        assert session.scalar(select(ReviewItem).where(ReviewItem.quote_id == quote_id)) is None


@pytest.mark.parametrize(
    "owners,expected,calls",
    [
        (["林舟", "林舟"], "林舟", 2),
        (["林舟", "许晴", "顾宁"], "顾宁", 3),
    ],
)
def test_actual_job_independent_review_and_evidence_based_third_identity(
    fake_provider_client, owners, expected, calls
):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("formal-chain")
    adapter = StageAdapter(owners)
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == calls
    with factory() as session:
        annotation = session.scalar(select(Annotation))
        assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == expected
        runs = list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"])))
        assert len(runs) == calls
        assert all(r.state is InferenceRunState.SUCCEEDED for r in runs)
        assert sum(json.loads(r.usage_json)["total_tokens"] for r in runs) == 30 * calls


@pytest.mark.parametrize("changed_after_call", [0, 1, 2])
def test_concurrent_character_updates_do_not_invalidate_sent_identity_profiles(
    fake_provider_client, changed_after_call
):
    client = fake_provider_client
    create, factory = prepare(client, auxiliary=True)
    job = create(f"concurrent-profiles-{changed_after_call}")
    if changed_after_call == 0:
        with transaction(factory) as session:
            row = session.get(Job, job["id"])
            settings = json.loads(row.range_json)
            settings.pop("review_protocol")
            row.range_json = json.dumps(settings)
            row.budget_json = json.dumps({"max_recheck_rounds": 0})

    def change_people():
        with transaction(factory) as session:
            person = session.scalar(select(BookCharacter).where(BookCharacter.canonical_name == "林舟"))
            person.canonical_name = "林舟新名"
            person.aliases_json = '["新增称呼"]'
            person.description = "下一章更新的说明"
            session.add(BookCharacter(book_version_id=person.book_version_id,
                                      canonical_name="新人物", source="USER", user_confirmed=True))

    adapter = StageAdapter(["林舟", "林舟"], pause=(changed_after_call or 1, change_people))
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == (1 if changed_after_call == 0 else 2)
    with factory() as session:
        current = session.scalar(select(BookCharacter).where(BookCharacter.canonical_name == "林舟新名"))
        assert current.description == "下一章更新的说明"
        assert json.loads(current.aliases_json) == ["新增称呼"]
        annotation = session.scalar(select(Annotation))
        assert session.get(SpeakerGroup, annotation.speaker_id).character_id == current.id
        assert session.scalar(select(BookCharacter).where(BookCharacter.canonical_name == "新人物"))


def test_deleted_identity_is_rejected_without_retrying_paid_calls(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("deleted-sent-identity")

    def remove_person():
        with transaction(factory) as session:
            person = session.scalar(select(BookCharacter).where(BookCharacter.canonical_name == "林舟"))
            session.delete(person)

    adapter = StageAdapter(["林舟", "林舟"], pause=(2, remove_person))
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.FAILED
    assert len(adapter.calls) == 2
    with factory() as session:
        assert "身份已删除或合并" in session.get(Job, job["id"]).last_error
        assert session.scalar(select(Annotation)) is None


def test_review_and_cached_replay_keep_independent_owner_and_auxiliary_notice(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client, auxiliary=True)

    class AuxiliaryStageAdapter(StageAdapter):
        async def generate_labels(self, payload):
            raw = await super().generate_labels(payload)
            raw["labels"][0].update(addressee="C999", addressee_evidence=["not-sent"])
            return raw

    adapter = AuxiliaryStageAdapter(["林舟", "林舟"])
    for key in ("auxiliary-first", "auxiliary-cache"):
        job = create(key)
        outcome = run_with_adapter(client, job["id"], adapter)
        assert outcome.state is JobState.COMPLETED, client.get(f"/api/jobs/{job['id']}").json()[
            "data"
        ]["last_error"]
        with factory() as session:
            annotation = session.scalar(select(Annotation))
            assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == "林舟"
            assert "已隔离" in session.get(Job, job["id"]).checkpoint_json
    assert len(adapter.calls) == 2


def test_cache_keeps_pending_owner_ceiling_without_new_review_calls(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    adapter = StageAdapter(["林舟", "林舟"], basis="style_only")
    for key in ("pending-first", "pending-replay"):
        job = create(key)
        outcome = run_with_adapter(client, job["id"], adapter)
        assert outcome.state is JobState.COMPLETED, outcome.errors
        with factory() as session:
            assert session.scalar(select(Annotation)).status is AnnotationStatus.PROVISIONAL
    assert len(adapter.calls) == 2


def test_retained_format_rows_survive_review_pause_without_repeating_calls(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True, context_policy="context-chapter-3")
    job = create("retained-review-pause")
    with transaction(factory) as session:
        session.get(Job, job["id"]).budget_json = json.dumps(
            {"max_recheck_rounds": 1, "max_format_retries": 1}
        )

    def pause():
        with transaction(factory) as session:
            session.get(Job, job["id"]).state = JobState.PAUSING

    class ChangingErrorAdapter(StageAdapter):
        async def generate_labels(self, request):
            output = await super().generate_labels(request)
            if len(self.calls) <= 2:
                output["labels"][len(self.calls) - 1]["evidence"] = ["UNSENT"]
            return output

    adapter = ChangingErrorAdapter(["林舟"], pause=(3, pause))
    first = run_with_adapter(client, job["id"], adapter)
    assert first.state is JobState.PAUSED, first.errors
    with transaction(factory) as session:
        session.get(Job, job["id"]).state = JobState.QUEUED
    second = run_with_adapter(client, job["id"], adapter)
    assert second.state is JobState.COMPLETED, second.errors
    assert len(adapter.calls) == 3
    with factory() as session:
        assert all(a.status is AnnotationStatus.ACCEPTED for a in session.scalars(select(Annotation)))
        assert session.scalar(select(ReviewItem)) is None
        assert session.scalar(select(ResultCache)) is None
        assert sum(json.loads(r.usage_json)["total_tokens"] for r in session.scalars(
            select(InferenceRun).where(InferenceRun.job_id == job["id"]))) == 90


def test_pause_after_received_review_resumes_without_repeating_either_call(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("pause-chain")

    def pause():
        with transaction(factory) as session:
            session.get(Job, job["id"]).state = JobState.PAUSING

    adapter = StageAdapter(["林舟", "林舟"], pause=(2, pause))
    first = run_with_adapter(client, job["id"], adapter)
    assert first.state is JobState.PAUSED
    with transaction(factory) as session:
        assert session.scalar(select(Annotation)) is None
        session.get(Job, job["id"]).state = JobState.QUEUED
    second = run_with_adapter(client, job["id"], adapter)
    assert second.state is JobState.COMPLETED, second.errors
    assert len(adapter.calls) == 2


@pytest.mark.parametrize("kind", ["speech", "thought", "quotation"])
def test_runtime_review_keeps_expression_kind_and_ownership(fake_provider_client, kind):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("owner-kind")
    adapter = StageAdapter(["林舟", "林舟"], kind=kind)
    outcome = run_with_adapter(client, job["id"], adapter)
    assert outcome.state is JobState.COMPLETED
    with factory() as session:
        annotation = session.scalar(select(Annotation))
        assert annotation.kind is QuoteKind(kind)
        assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == "林舟"


@pytest.mark.parametrize("truncated", [False, True])
@pytest.mark.parametrize("failure_stage", [2, 3])
def test_failed_extra_stage_is_charged_and_preserves_first_candidate(
    fake_provider_client, failure_stage, truncated,
):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("failed-extra")
    if truncated:
        with transaction(factory) as session:
            session.get(Job, job["id"]).budget_json = json.dumps({
                "max_recheck_rounds": 1, "max_format_retries": 2,
            })

    class BadStage(StageAdapter):
        async def generate_labels(self, payload):
            response = await super().generate_labels(payload)
            if len(self.calls) == failure_stage:
                if truncated:
                    raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "截断", details={
                        "usage": response["_usage"], "finish_reason": "length",
                    })
                response["labels"] = []
            return response

    adapter = BadStage(["林舟", "许晴", "顾宁"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == failure_stage
    with factory() as session:
        annotation = session.scalar(select(Annotation))
        assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == "林舟"
        if failure_stage == 3:
            assert annotation.status is AnnotationStatus.PROVISIONAL
        runs = list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"])))
        assert sum(json.loads(r.usage_json)["total_tokens"] for r in runs) == failure_stage * 30
        assert any(r.state is InferenceRunState.FAILED for r in runs)


@pytest.mark.parametrize("valid", [False, True])
def test_closed_json_at_limit_checks_labels_before_resending(fake_provider_client, valid):
    client = fake_provider_client
    create, factory = prepare(client, context_policy="context-chapter-3")
    job = create("closed-at-limit")
    with transaction(factory) as session:
        session.get(Job, job["id"]).budget_json = json.dumps({
            "max_recheck_rounds": 0, "max_format_retries": 2,
        })

    class Closed(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if not valid:
                result["labels"] = []
            return ProviderResult(result, receipt={"response": {
                "choices": [{"finish_reason": "length"}],
            }})

    adapter = Closed(["林舟"])
    outcome = run_with_adapter(client, job["id"], adapter)
    assert len(adapter.calls) == 1
    assert outcome.state is (JobState.COMPLETED if valid else JobState.PAUSED)
    with factory() as session:
        assert bool(session.scalar(select(Annotation))) is valid
        if not valid:
            paused = session.get(Job, job["id"])
            assert json.loads(paused.progress_json)["output_truncated"]
            assert "拆小" not in paused.last_error


def test_manual_owner_locked_during_review_is_not_overwritten(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("manual-inflight")
    # Establish a prior candidate using the same range, without the staged protocol.
    with transaction(factory) as session:
        row = session.get(Job, job["id"])
        data = json.loads(row.range_json)
        data.pop("review_protocol")
        row.range_json = json.dumps(data)
        row.budget_json = json.dumps({"max_recheck_rounds": 0})
    first = StageAdapter(["林舟"])
    run_with_adapter(client, job["id"], first)
    second_job = create("manual-review")

    def lock():
        with transaction(factory) as session:
            annotation = session.scalar(select(Annotation))
            annotation.user_locked = True
            annotation.source = AnnotationSource.USER

    adapter = StageAdapter(["许晴", "许晴"], pause=(2, lock))
    result = run_with_adapter(client, second_job["id"], adapter)
    assert result.state is JobState.COMPLETED
    with factory() as session:
        annotation = session.scalar(select(Annotation))
        assert annotation.source is AnnotationSource.USER and annotation.user_locked
        assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == "林舟"


@pytest.mark.parametrize("kind", ["speech", "thought", "quotation"])
@pytest.mark.parametrize("unknown", [False, True])
def test_actual_manual_expression_correction_during_review_preserves_entire_answer(
    fake_provider_client,
    kind,
    unknown,
):
    from ndr.corrections.history import annotation_snapshot

    client = fake_provider_client
    create, factory = prepare(client)
    prior_job = create("manual-expression-prior")
    with transaction(factory) as session:
        row = session.get(Job, prior_job["id"])
        data = json.loads(row.range_json)
        data.pop("review_protocol")
        row.range_json = json.dumps(data)
        row.budget_json = json.dumps({"max_recheck_rounds": 0})
    run_job(
        factory,
        client.app.state.settings,
        job_id=prior_job["id"],
        adapter_factory=lambda *_: StageAdapter(["林舟"]),
    )
    job = create("manual-expression-review")
    saved = {}

    def correct():
        with factory() as session:
            target = session.scalar(select(Annotation))
            quote_id, version = target.quote_id, target.version
        response = client.post(
            f"/api/quotes/{quote_id}/corrections",
            json={
                "action": "set_kind",
                "kind": kind,
                "expected_version": version,
            },
        )
        assert response.status_code == 201, response.text
        if unknown:
            response = client.post(
                f"/api/quotes/{quote_id}/corrections", json={"action": "mark_unknown"}
            )
            assert response.status_code == 201, response.text
        with factory() as session:
            saved.update(annotation_snapshot(session.scalar(select(Annotation))))

    adapter = StageAdapter(["许晴", "许晴"], pause=(2, correct), kind="quotation")
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED
    with factory() as session:
        annotation = session.scalar(select(Annotation))
        assert annotation_snapshot(annotation) == saved
        assert annotation.kind.value == kind and annotation.user_locked
        assert annotation.source is AnnotationSource.USER
        if unknown:
            assert annotation.speaker_id is None and annotation.status is AnnotationStatus.UNKNOWN
        else:
            assert session.get(SpeakerGroup, annotation.speaker_id).canonical_name == "林舟"


@pytest.mark.parametrize("kind", [ProviderErrorKind.TIMEOUT, ProviderErrorKind.UNKNOWN_OUTCOME])
def test_review_timeout_stops_without_applying_or_automatically_repeating(fake_provider_client, kind):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("stage-timeout")

    class TimeoutStage(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if payload.get("review_stage"):
                raise ProviderError(kind, "isolated unknown outcome")
            return result

    adapter = TimeoutStage(["林舟", "林舟"])
    for _ in range(2):
        result = run_with_adapter(client, job["id"], adapter)
        assert result.state is JobState.NEEDS_RECONCILIATION
    assert len(adapter.calls) == 2
    with factory() as session:
        assert session.scalar(select(Annotation)) is None
        runs = list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"])))
        assert len(runs) == 2
        assert sum(r.state is InferenceRunState.UNKNOWN_OUTCOME for r in runs) == 1
        assert sum(r.usage_json is None for r in runs) == 1


def test_changed_identity_after_pause_refuses_restore_without_new_call(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("stale-stage")

    def pause():
        with transaction(factory) as session:
            session.get(Job, job["id"]).state = JobState.PAUSING

    adapter = StageAdapter(["林舟", "林舟"], pause=(2, pause))
    run_with_adapter(client, job["id"], adapter)
    with transaction(factory) as session:
        person = session.scalar(select(BookCharacter).where(BookCharacter.canonical_name == "林舟"))
        person.canonical_name = "更名后"
        session.get(Job, job["id"]).state = JobState.QUEUED
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.FAILED
    assert len(adapter.calls) == 2
    with factory() as session:
        assert session.scalar(select(Annotation)) is None


def test_format_failure_and_corrected_response_are_both_reused_after_pause(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("format-stage-resume")
    with transaction(factory) as session:
        session.get(Job, job["id"]).budget_json = json.dumps(
            {"max_recheck_rounds": 1, "max_format_retries": 1}
        )

    def pause():
        with transaction(factory) as session:
            session.get(Job, job["id"]).state = JobState.PAUSING

    class RetryStage(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if len(self.calls) == 2:
                raise ProviderError(
                    ProviderErrorKind.INVALID_OUTPUT,
                    "specific original schema fault",
                    details={"usage": result["_usage"]},
                )
            return result

    adapter = RetryStage(["林舟", "林舟", "林舟"], pause=(3, pause))
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.PAUSED
    with transaction(factory) as session:
        session.get(Job, job["id"]).state = JobState.QUEUED
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 3
    assert (
        "specific original schema fault" in adapter.calls[2]["payload"]["messages"][-1]["content"]
    )
    with factory() as session:
        attempts = list(
            session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"]))
        )
        assert len(attempts) == 3
        assert sum(json.loads(a.usage_json)["total_tokens"] for a in attempts) == 90


@pytest.mark.parametrize("mode", ["current", "legacy", "changed", "retry"])
def test_sparse_adjudication_resume_binds_protocol_and_keeps_real_answers(fake_provider_client, mode):
    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True, auxiliary=True)
    job = create("sparse-adjudication")
    if mode in {"legacy", "retry"}:
        with transaction(factory) as session:
            stored = session.get(Job, job["id"])
            if mode == "legacy":
                scope = json.loads(stored.range_json)
                assert scope.pop("adjudication_protocol") == ADJUDICATION_VERSION
                stored.range_json = json.dumps(scope)
            else:
                stored.budget_json = json.dumps({"max_recheck_rounds": 1, "max_format_retries": 1})

    def pause():
        with transaction(factory) as session:
            session.get(Job, job["id"]).state = JobState.PAUSING

    class SparseAdapter(StageAdapter):
        async def generate_labels(self, request):
            result = await super().generate_labels(request)
            stage = request.get("review_stage", "")
            data = json.loads(request["messages"][1]["content"])
            if stage.startswith("review:"):
                result["labels"][1]["character"] = next(
                    c["id"] for c in data["candidates"] if c["name"] == "许晴"
                )
            elif stage.startswith("adjudication:"):
                assert request["messages"][:2] == self.calls[1]["payload"]["messages"][:2]
                prompt = request["messages"][2]["content"]
                plans = json.loads(prompt.rsplit("\n", 1)[1])
                assert len(plans["first"]["labels"]) == len(plans["review"]["labels"]) == 2
                assert plans.get("targets") == (None if mode == "legacy" else data["targets"][1:])
                if mode == "legacy":
                    assert list(plans) == ["first", "review"]
                    assert prompt == (
                        "双方答案仅是候选，请根据完整原文和双方证据裁决。"
                        "允许有证据的第三种人物答案；无法区分则未知。"
                        "不得改变场景，breaks为空。\n"
                    ) + json.dumps(plans, ensure_ascii=False, separators=(",", ":"))
                result["labels"] = result["labels"][1:]
                if mode == "retry" and len(self.calls) == 3:
                    result["labels"][0]["q"] = []
            return result

    adapter = SparseAdapter(["林舟", "林舟", "顾宁"], pause=(3, pause))

    def run():
        return run_with_adapter(client, job["id"], adapter)

    assert run().state is JobState.PAUSED
    with transaction(factory) as session:
        stored = session.get(Job, job["id"])
        checkpoint = json.loads(stored.checkpoint_json)
        entry = next(iter(checkpoint["expression_reviews"].values()))
        assert entry.get("adjudication_protocol") == (None if mode == "legacy" else ADJUDICATION_VERSION)
        if mode == "changed":
            entry.pop("adjudication_protocol")
            stored.checkpoint_json = json.dumps(checkpoint)
        stored.state = JobState.QUEUED
    outcome = run()
    assert len(adapter.calls) == (4 if mode == "retry" else 3)
    if mode == "retry":
        assert "目标编号" in adapter.calls[-1]["payload"]["messages"][-1]["content"]
    if mode == "changed":
        assert outcome.state is JobState.FAILED and "invalid_review_restore" in outcome.errors
        return
    assert outcome.state is JobState.COMPLETED, outcome.errors
    with factory() as session:
        first, second = session.scalars(
            select(Annotation).join(Quote, Quote.id == Annotation.quote_id).order_by(Quote.start_cp)
        )
        assert session.get(SpeakerGroup, first.speaker_id).canonical_name == "林舟"
        assert first.status is AnnotationStatus.ACCEPTED
        if mode == "legacy":
            assert second.status is AnnotationStatus.PROVISIONAL
        else:
            assert second.status is AnnotationStatus.ACCEPTED
            assert session.get(SpeakerGroup, second.speaker_id).canonical_name == "顾宁"


@pytest.mark.parametrize("verdict", ["support_challenger", "undecidable"])
def test_agreement_challenge_requires_separate_actual_verification(fake_provider_client, verdict):
    client = fake_provider_client
    create, factory = prepare(client, all_quotes=True)
    job = create("agreement-verifier")

    class ChallengeAdapter(StageAdapter):
        async def generate_labels(self, payload):
            if payload.get("review_stage", "").startswith("verification:"):
                assert payload["json_object"] is True
                assert "json" in payload["messages"][0]["content"].lower()
                self.calls.append({"payload": deepcopy(payload)})
                data = json.loads(payload["messages"][1]["content"])
                request = json.loads(payload["messages"][-1]["content"])
                evidence = next(
                    row["ref"]
                    for row in data["context"]
                    if row["text"].strip()
                    and row.get("kind") not in {"inner_gap", "outer_gap"}
                    and row["ref"] != request["targets"][0]
                )
                return {
                    "checks": [
                        {
                            "q": q,
                            "verdict": verdict,
                            "evidence": [evidence],
                            "contradiction_evidence": [evidence],
                            "reason": "独立原创核验",
                        }
                        for q in request["targets"]
                    ],
                    "_usage": {
                        "input_tokens": 10,
                        "output_tokens": 20,
                        "total_tokens": 30,
                        "unknown": False,
                    },
                }
            result = await super().generate_labels(payload)
            if payload.get("review_stage", "").startswith("review:"):
                data = json.loads(payload["messages"][1]["content"])
                second = next(c["id"] for c in data["candidates"] if c["name"] == "许晴")
                result["labels"][1]["character"] = second
            return result

    adapter = ChallengeAdapter(["林舟", "林舟", "顾宁"])
    outcome = run_with_adapter(client, job["id"], adapter)
    assert outcome.state is JobState.COMPLETED, outcome.errors
    assert len(adapter.calls) == 4
    with factory() as session:
        rows = session.execute(
            select(Annotation, Quote)
            .join(Quote, Quote.id == Annotation.quote_id)
            .order_by(Quote.start_cp)
        ).all()
        assert len(rows) == 2
        if verdict == "support_challenger":
            assert session.get(SpeakerGroup, rows[0][0].speaker_id).canonical_name == "顾宁"
        else:
            assert rows[0][0].status is AnnotationStatus.PROVISIONAL
        assert session.get(SpeakerGroup, rows[1][0].speaker_id).canonical_name == "顾宁"


def test_corrupt_review_cache_cannot_upgrade_pending_or_trigger_new_calls(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    adapter = StageAdapter(["林舟", "林舟"], basis="style_only")
    job = create("corrupt-cache-first")
    run_with_adapter(client, job["id"], adapter)
    with transaction(factory) as session:
        cache = session.scalar(
            select(ResultCache).where(ResultCache.schema_version == "expr-review-1")
        )
        payload = json.loads(cache.result_json)
        payload["owner_approvals"] = {}
        cache.result_json = json.dumps(payload)
    replay = create("corrupt-cache-replay")
    result = run_with_adapter(client, replay["id"], adapter)
    assert result.state is JobState.FAILED
    assert len(adapter.calls) == 2
    with factory() as session:
        assert session.scalar(select(Annotation)).status is AnnotationStatus.PROVISIONAL


def test_review_reference_policy_does_not_reuse_old_review_cache(
    fake_provider_client, monkeypatch
):
    from ndr.llm import original_evidence

    client = fake_provider_client
    create, factory = prepare(client)
    with monkeypatch.context() as patch:
        patch.setattr(original_evidence, "REFERENCE_POLICY_VERSION", "old-narration-exclusion")
        old = create("old-reference-policy")
        adapter = StageAdapter(["许晴", "许晴"])
        result = run_with_adapter(client, old["id"], adapter)
        assert result.state is JobState.COMPLETED
        assert len(adapter.calls) == 2
    new = create("new-reference-policy")
    adapter = StageAdapter(["林舟", "林舟"])
    result = run_with_adapter(client, new["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 2
    with factory() as session:
        assert len(list(session.scalars(select(ResultCache)))) == 2
        row = session.scalar(select(Annotation))
        assert session.get(SpeakerGroup, row.speaker_id).canonical_name == "林舟"


def test_explicit_retry_repeats_only_unknown_stage_not_received_primary(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job = create("explicit-stage-retry")

    class OnceTimeout(StageAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if len(self.calls) == 2:
                raise ProviderError(ProviderErrorKind.TIMEOUT, "once timeout")
            return result

    adapter = OnceTimeout(["林舟", "林舟", "林舟"])
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.NEEDS_RECONCILIATION
    with transaction(factory) as session:
        action = reconcile_job(session, session.get(Job, job["id"]), action="retry")
        assert len(action["affected_windows"]) == 1
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 3
    assert adapter.calls[2]["payload"]["review_generation"] == 1
    with factory() as session:
        attempts = list(
            session.scalars(select(InferenceRun).where(InferenceRun.job_id == job["id"]))
        )
        assert len(attempts) == 3 and sum(a.usage_json is None for a in attempts) == 1
