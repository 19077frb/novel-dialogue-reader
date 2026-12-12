import json
from copy import deepcopy
from dataclasses import replace

import pytest
from sqlalchemy import select

from fixtures.jobs import run_with_adapter
from ndr.context.budget import CHAPTER_POLICY
from ndr.context.service import load_window_inputs, plan_range
from ndr.domain.enums import AnnotationStatus, JobState, ReadingMode, ReviewReason
from ndr.jobs.scheduler import run_job
from ndr.llm.adapters.fake import FakeProviderAdapter
from ndr.llm.errors import ProviderError, ProviderErrorKind
from ndr.storage.models import Annotation, BookVersion, InferenceRun, Job, Quote, ReviewItem

TEXT = "第一章\n章首身份证据。\n林舟说：「你好。」\n陆欣答：「再见。」\n章末身份证据。\n第二章\n未来秘密。\n「下一章对白。」\n"


def prepare(client, text=TEXT):
    response = client.post(
        "/api/books/import",
        files={
            "file": ("whole.txt", text.encode(), "text/plain"),
        },
    )
    assert response.status_code == 202, response.text
    data = response.json()["data"]
    profile = client.post(
        "/api/model-profiles",
        json={
            "name": "whole",
            "protocol": "fake-provider",
            "base_url": "http://127.0.0.1:1",
            "model": "fake",
            "credential_mode": "none",
        },
    ).json()["data"]
    with client.app.state.session_factory() as session:
        version = session.get(BookVersion, data["book_version_id"])
        inputs = load_window_inputs(
            session, client.app.state.settings, version, policy=CHAPTER_POLICY
        )
    return data, profile, inputs


def create(
    client, data, profile, *, scope=None, selected=None, horizon=None, mode="initial", rounds=None,
    retries=0,
):
    scope = {
        "context_policy": "context-chapter-1",
        "output_protocol": "expression-production-1",
        **(scope or {}),
    }
    response = client.post(
        "/api/jobs",
        json={
            "book_id": data["book_id"],
            "profile_id": profile["id"],
            "range": scope,
            "selected_window_ids": selected,
            "reading_mode": mode,
            "visible_horizon_cp": horizon,
            "budget": {
                "max_format_retries": retries,
                **({"max_recheck_rounds": rounds} if rounds is not None else {}),
            },
            "run_now": False,
            "idempotency_key": "whole",
        },
    )
    assert response.status_code == 202, response.text
    return response.json()["data"]


class WholeAdapter(FakeProviderAdapter):
    async def generate_labels(self, payload):
        self.calls.append({"payload": deepcopy(payload)})
        data = json.loads(payload["messages"][1]["content"])
        return {
            "labels": [
                {
                    "q": q,
                    "kind": "speech",
                    "character": None,
                    "basis": "insufficient",
                    "evidence": [],
                }
                for q in data["targets"]
            ],
            "breaks": [],
            "_usage": {"total_tokens": 11},
        }


class AuxiliaryAdapter(WholeAdapter):
    def __init__(self, *, dependent=False, bad_main=False):
        super().__init__()
        self.dependent = dependent
        self.bad_main = bad_main

    async def generate_labels(self, payload):
        result = await super().generate_labels(payload)
        sent = json.loads(payload["messages"][1]["content"])
        proof = next(
            row["ref"]
            for row in sent["context"]
            if "林舟" in row["text"] and row["ref"] not in sent["targets"]
        )
        result["new_characters"] = [
            {"ref": "N1", "name": "林舟", "description": "开口说话的林舟", "evidence": [proof]}
        ]
        for row in result["labels"]:
            row.update(character="N1", basis="direct", evidence=[proof])
        result["labels"][0].update(
            addressee="C999",
            addressee_evidence=["not-sent"],
            owner_depends_on_addressee=self.dependent,
        )
        if self.bad_main:
            result["labels"][0]["evidence"] = ["not-sent"]
        return result


@pytest.mark.parametrize("dependent", [False, True])
def test_actual_auxiliary_isolation_preserves_main_or_holds_shared_identity(
    migrated_client, dependent
):
    client = migrated_client
    data, profile, inputs = prepare(client)
    job = create(
        client,
        data,
        profile,
        scope={
            "end_cp": inputs.source_ranges[0][1],
            "auxiliary_protocol": "expression-auxiliary-isolation-1",
        },
    )
    adapter = AuxiliaryAdapter(dependent=dependent)
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, client.get(f"/api/jobs/{job['id']}").json()["data"][
        "last_error"
    ]
    assert result.calls == 1 and len(adapter.calls) == 1
    detail = client.get(f"/api/jobs/{job['id']}").json()["data"]
    assert "已隔离" in json.dumps(detail, ensure_ascii=False)
    assert detail["usage"]["total_tokens"] == 11
    restored = run_with_adapter(client, job["id"], adapter)
    assert restored.calls == 0 and len(adapter.calls) == 1


@pytest.mark.parametrize(
    "version,bad_main", [(None, False), ("expression-auxiliary-isolation-1", True)]
)
def test_final_recovery_never_accepts_bad_main_or_undeclared_auxiliary_fields(
    migrated_client, version, bad_main
):
    client = migrated_client
    data, profile, inputs = prepare(client)
    scope = {"end_cp": inputs.source_ranges[0][1]}
    if version:
        scope["auxiliary_protocol"] = version
    job = create(client, data, profile, scope=scope)
    adapter = AuxiliaryAdapter(bad_main=bad_main)
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and len(adapter.calls) == 1
    with client.app.state.session_factory() as session:
        annotations = list(session.scalars(select(Annotation).join(Quote).order_by(Quote.start_cp)))
        assert len(annotations) == 2
        assert annotations[0].status is AnnotationStatus.PROVISIONAL
        assert annotations[0].speaker_id
        assert annotations[1].status is AnnotationStatus.ACCEPTED
        warning = session.scalar(select(ReviewItem))
        assert warning.reason is ReviewReason.MODEL_OUTPUT_WARNING
        assert warning.quote_id == annotations[0].quote_id


def test_actual_job_request_sends_whole_chapter_not_next_chapter(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    end = inputs.source_ranges[0][1]
    job = create(client, data, profile, scope={"start_cp": 0, "end_cp": end})
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and result.calls == 1, (
        result.errors,
        client.get(f"/api/jobs/{job['id']}").json()["data"]["last_error"],
    )
    sent = json.loads(adapter.calls[0]["payload"]["messages"][1]["content"])
    assert "".join(f["text"] for f in sent["context"]) == inputs.canonical_text[:end]
    assert "未来秘密" not in json.dumps(sent, ensure_ascii=False)
    assert len(sent["targets"]) == 2
    assert max(fragment["end_cp"] for fragment in sent["context"]) == end
    assert run_with_adapter(client, job["id"], adapter).calls == 0


def test_estimation_respects_the_explicit_policy_and_execution_window_ids(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    scope = {"context_policy": "context-chapter-1", "end_cp": inputs.source_ranges[0][1]}
    response = client.post(f"/api/books/{data['book_id']}/estimates", json={"range": scope})
    assert response.status_code == 200, response.text
    estimate = response.json()["data"]
    assert estimate["policy"]["full_source"] and estimate["window_count"] == 1
    job = create(client, data, profile, scope=scope)
    result = run_job(
        client.app.state.session_factory,
        client.app.state.settings,
        job_id=job["id"],
        adapter_factory=lambda *_: WholeAdapter(),
    )
    assert result.state is JobState.COMPLETED
    actual = client.get(f"/api/jobs/{job['id']}").json()["data"]
    assert [w["window_id"] for w in actual["windows"]] == [
        w["window_id"] for w in estimate["windows"]
    ]


@pytest.mark.parametrize("legacy", [False, True])
def test_truncated_answer_splits_only_unsaved_targets_on_explicit_resume(
    migrated_client, monkeypatch, legacy,
):
    client = migrated_client
    text = "第一章\n" + "".join(f"林舟说：「回答{i}。」\n" for i in range(124))
    data, profile, inputs = prepare(client, text + "第二章\n「未来对白。」\n")
    scope = {"context_policy": "context-chapter-3", "output_protocol": "expression-production-1"}
    url = f"/api/books/{data['book_id']}/estimates"
    estimate = client.post(url, json={"range": scope}).json()["data"]
    first, second = estimate["windows"]
    assert first["target_count"] == 124 and first["answer_batches"] == 2
    assert "answer_batches" not in second and estimate["window_count"] == 2
    assert estimate["total_tokens"] == first["estimated_tokens"] + second["estimated_tokens"]
    chosen = [first["window_id"]]
    job = create(client, data, profile, scope=scope, selected=chosen, retries=2)
    job_id = job["id"]
    detail_url = f"/api/jobs/{job_id}"
    factory = client.app.state.session_factory
    if legacy:
        with factory() as session:
            saved = session.get(Job, job_id)
            original = json.loads(saved.range_json)
            original.pop("answer_batch_version")
            saved.range_json = json.dumps(original)
            session.commit()

    class TruncateOnce(WholeAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if len(self.calls) == (1 if legacy else 2):
                raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "输出已被截断", details={
                    "finish_reason": "length", "requested_max_tokens": 32000,
                    "usage": {"total_tokens": 32055}, "body": '{"labels":[{"q":"Q1"',
                })
            return result

    adapter = TruncateOnce()
    monkeypatch.setattr("ndr.jobs.scheduler._build_adapter", lambda *a, **kw: adapter)
    assert run_with_adapter(client, job_id, adapter).state is JobState.PAUSED
    paused = client.get(detail_url).json()["data"]
    assert paused["progress"]["output_truncated"] and "拆小" in paused["last_error"]
    assert paused["remaining_windows"] == 1
    assert paused["calls"] == len(adapter.calls) == (1 if legacy else 2)
    assert client.post(url, json={"range": scope}).json()["data"]["windows"][0][
        "processing_status"
    ] == "failed"
    with factory() as session:
        assert len(list(session.scalars(select(Annotation)))) == (0 if legacy else 62)
        if legacy:
            saved = session.get(Job, job_id)
            progress = json.loads(saved.progress_json)
            progress.pop("output_truncated")
            saved.progress_json = json.dumps(progress)
            saved.last_error = "INVALID_MODEL_OUTPUT: 输出已被截断"
            session.commit()

    response = client.post(f"{detail_url}/resume?expected_calls={paused['calls']}")
    assert response.status_code == 202 and response.json()["data"]["job_id"] == job_id
    done = client.get(detail_url).json()["data"]
    assert done["state"] == "COMPLETED", done["last_error"]
    assert done["range"]["selected_window_ids"] == chosen
    assert done["remaining_windows"] == 0 and done["windows_total"] == (2 if legacy else 3)
    assert done["usage"]["total_tokens"] == 32055 + 11 * done["windows_total"]
    assert client.post(f"{detail_url}/resume?expected_calls={paused['calls']}").status_code == 409
    requests = [call["payload"] for call in adapter.calls]
    lengths = [len(p["target_quote_ids"]) for p in requests]
    assert lengths == ([124, 62, 62] if legacy else [62, 62, 31, 31])
    successful = requests[:paused["calls"] - 1] + requests[paused["calls"]:]
    end = inputs.source_ranges[0][1]
    assert [q for p in successful for q in p["target_quote_ids"]] == [
        q.quote_id for q in inputs.quotes if q.start_cp < end
    ]
    for payload in successful:
        sent = json.loads(payload["messages"][1]["content"])
        assert "".join(f["text"] for f in sent["context"]) == inputs.canonical_text[:end]
        labels = [f["ref"] for f in sent["context"] if f["kind"] == "target_quote"]
        assert labels == sent["targets"] and len(labels) <= 64
    status = client.post(url, json={"range": scope}).json()["data"]["windows"]
    assert [item["processing_status"] for item in status] == ["completed", "unprocessed"]


def test_repeated_truncation_keeps_failed_filter_and_never_restarts_saved_batches(
    migrated_client, monkeypatch,
):
    client = migrated_client
    text = "第一章\n" + "".join(f"「第{i}天。」" for i in range(65))
    data, profile, _ = prepare(client, text)
    scope = {"context_policy": "context-chapter-3", "output_protocol": "expression-production-1"}
    job = create(client, data, profile, scope=scope, retries=1)
    url = f"/api/jobs/{job['id']}"

    class Repeat(WholeAdapter):
        async def generate_labels(self, payload):
            result = await super().generate_labels(payload)
            if len(self.calls) in (2, 4):
                raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "截断", details={
                    "finish_reason": "length", "usage": {"total_tokens": 55},
                })
            return result

    adapter = Repeat()
    monkeypatch.setattr("ndr.jobs.scheduler._build_adapter", lambda *a, **kw: adapter)
    assert run_with_adapter(client, job["id"], adapter).state is JobState.PAUSED
    assert client.post(url + "/resume?expected_calls=2").status_code == 202
    assert client.post(url + "/resume?expected_calls=2").status_code == 409
    partial = client.post(
        f"/api/books/{data['book_id']}/estimates", json={"range": scope},
    ).json()["data"]["windows"][0]
    assert partial["processing_status"] == "failed" and partial["processed_target_count"] == 48
    assert client.post(url + "/resume").status_code == 202
    done = client.get(url).json()["data"]
    assert done["state"] == "COMPLETED" and done["usage"]["total_tokens"] == 154
    assert [len(c["payload"]["target_quote_ids"]) for c in adapter.calls] == [
        32, 33, 16, 17, 8, 9,
    ]


def test_selected_window_does_not_add_targets_from_other_chapters(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    with client.app.state.session_factory() as session:
        version = session.get(BookVersion, data["book_version_id"])
        plan = plan_range(session, client.app.state.settings, version, policy=CHAPTER_POLICY)
    assert len(plan.windows) == 2
    job = create(client, data, profile, selected=[plan.windows[1].window_id])
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and result.calls == 1
    sent = json.loads(adapter.calls[0]["payload"]["messages"][1]["content"])
    assert len(sent["targets"]) == 1
    assert (
        "".join(f["text"] for f in sent["context"])
        == inputs.canonical_text[inputs.source_ranges[1][0] :]
    )


def test_partial_range_never_expands_back_to_whole_book_or_chapter(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    first = inputs.quotes[0]
    job = create(client, data, profile, scope={"start_cp": first.start_cp, "end_cp": first.end_cp})
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED and result.calls == 1
    sent = json.loads(adapter.calls[0]["payload"]["messages"][1]["content"])
    assert (
        "".join(f["text"] for f in sent["context"])
        == inputs.canonical_text[first.start_cp : first.end_cp]
    )


@pytest.mark.parametrize("evidence", [False, True])
def test_complete_review_never_expands_a_selected_partial_range(migrated_client, evidence):
    client = migrated_client
    data, profile, inputs = prepare(client)
    first = inputs.quotes[0]
    scope = {"start_cp": first.start_cp, "end_cp": first.end_cp}
    if evidence:
        scope["review_protocol"] = "expression-evidence-review-1"
    job = create(client, data, profile, scope=scope, rounds=1)
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 2
    for call in adapter.calls:
        sent = json.loads(call["payload"]["messages"][1]["content"])
        assert (
            "".join(f["text"] for f in sent["context"])
            == inputs.canonical_text[first.start_cp : first.end_cp]
        )


def test_oversized_unit_fails_zero_calls_instead_of_leaving_running(migrated_client):
    client = migrated_client
    data, profile, _ = prepare(client)
    job = create(client, data, profile)
    adapter = WholeAdapter()
    result = run_with_adapter(
        client, job["id"], adapter, policy=replace(CHAPTER_POLICY, context_tokens=5)
    )
    assert result.state is JobState.FAILED and result.calls == 0 and not adapter.calls
    with client.app.state.session_factory() as session:
        row = session.get(Job, job["id"])
        assert row.state is JobState.FAILED and "未截断" in row.last_error
        assert not list(session.scalars(select(InferenceRun).where(InferenceRun.job_id == row.id)))


def test_initial_target_beyond_horizon_is_refused_before_call(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    job = create(client, data, profile, horizon=inputs.quotes[0].end_cp)
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.FAILED and not adapter.calls
    assert "invalid_full_context" in result.errors


def test_estimate_surfaces_oversized_complete_source_as_validation_error(migrated_client):
    client = migrated_client
    data, _, _ = prepare(client, "第一章\n" + "叙述" * 17000 + "「你好。」")
    response = client.post(
        f"/api/books/{data['book_id']}/estimates",
        json={"range": {"context_policy": "context-chapter-1"}},
    )
    assert response.status_code == 422
    assert "未截断" in response.json()["error"]["message"]


def test_full_policy_requires_explicit_short_owner_protocol(migrated_client):
    client = migrated_client
    data, _, _ = prepare(client)
    response = client.post(
        "/api/jobs",
        json={
            "book_id": data["book_id"],
            "range": {"context_policy": "context-chapter-1"},
            "run_now": False,
            "idempotency_key": "old",
        },
    )
    assert response.status_code == 422
    assert "短表达协议" in response.json()["error"]["message"]


def test_reread_keeps_same_source_but_may_ignore_initial_horizon(migrated_client):
    client = migrated_client
    data, profile, inputs = prepare(client)
    end = inputs.source_ranges[0][1]
    job = create(client, data, profile, scope={"end_cp": end}, horizon=0, mode="reread")
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED
    sent = json.loads(adapter.calls[0]["payload"]["messages"][1]["content"])
    with client.app.state.session_factory() as session:
        assert (
            json.loads(session.get(Job, job["id"]).range_json)["reading_mode"]
            == ReadingMode.REREAD.value
        )
    assert "".join(f["text"] for f in sent["context"]) == inputs.canonical_text[:end]


@pytest.mark.parametrize("rounds", [0, 1, 2])
def test_estimate_includes_three_possible_evidence_stages_per_round(migrated_client, rounds):
    client = migrated_client
    data, _, inputs = prepare(client)
    scope = {"context_policy": "context-chapter-1", "end_cp": inputs.source_ranges[0][1]}
    baseline = client.post(f"/api/books/{data['book_id']}/estimates", json={"range": scope}).json()[
        "data"
    ]
    response = client.post(
        f"/api/books/{data['book_id']}/estimates",
        json={
            "range": {**scope, "review_protocol": "expression-evidence-review-1"},
            "budget": {"max_recheck_rounds": rounds},
        },
    )
    assert response.status_code == 200, response.text
    estimate = response.json()["data"]
    assert estimate["total_tokens"] == baseline["total_tokens"] * (1 + 3 * rounds)
    assert estimate["windows"][0]["estimated_tokens"] == estimate["total_tokens"]
    assert estimate["policy"]["review_protocol"] == "expression-evidence-review-1"
    assert "未构成上限" in "".join(estimate["notes"])
    assert (
        client.post(
            f"/api/books/{data['book_id']}/estimates",
            json={
                "range": {**scope, "review_protocol": "unrecognized"},
            },
        ).status_code
        == 422
    )


@pytest.mark.parametrize(
    "strategy",
    [
        "legacy",
        "complete",
        "complete-review",
        "complete-blocks",
        "complete-blocks-review",
        "complete-blocks-isolated",
        "complete-blocks-isolated-review",
    ],
)
def test_recheck_strategy_keeps_server_scope_and_does_not_call_at_creation(
    migrated_client, strategy
):
    _recheck_strategy_creation(migrated_client, strategy)


def test_feedback_recheck_strategy_requires_rounds_and_preserves_server_scope(migrated_client):
    _recheck_strategy_creation(migrated_client, "complete-blocks-isolated-feedback-review")


@pytest.mark.parametrize("reading_mode", ["initial", "reread"])
def test_actual_local_feedback_uses_frozen_scope_and_one_feedback_stage(
    migrated_client, reading_mode
):
    client = migrated_client
    _, profile, inputs = prepare(client)
    response = client.post(
        f"/api/quotes/{inputs.quotes[0].quote_id}/recheck",
        json={
            "profile_id": profile["id"],
            "dialogue_strategy": "complete-blocks-isolated-feedback-review",
            "reading_mode": reading_mode,
            "budget": {"max_recheck_rounds": 1, "max_format_retries": 0},
            "idempotency_key": "local-feedback",
            "run_now": False,
        },
    )
    assert response.status_code == 202, response.text
    job = response.json()["data"]

    class EmptyFeedbackAdapter(WholeAdapter):
        async def generate_labels(self, payload):
            raw = await super().generate_labels(payload)
            if payload.get("review_stage") == "identity_feedback:1":
                return {
                    "schema_version": "identity-feedback-1",
                    "issues": [],
                    "proposal": json.loads(payload["messages"][-1]["content"])[
                        "primary_proposal"
                    ],
                    "_usage": raw["_usage"],
                }
            return raw

    adapter = EmptyFeedbackAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert len(adapter.calls) == 3
    assert sum(c["payload"].get("review_stage") == "identity_feedback:1" for c in adapter.calls) == 1
    for call in adapter.calls:
        sent = json.loads(call["payload"]["messages"][1]["content"])
        assert "未来秘密" not in "".join(f["text"] for f in sent["context"])
    with client.app.state.session_factory() as session:
        checkpoint = json.loads(session.get(Job, job["id"]).checkpoint_json)
        assert next(iter(checkpoint["expression_reviews"].values()))["identity_feedback"][
            "issues"
        ] == []


@pytest.mark.parametrize(
    "strategy",
    [
        "complete",
        "complete-review",
        "complete-blocks",
        "complete-blocks-review",
        "complete-blocks-isolated",
        "complete-blocks-isolated-review",
    ],
)
def test_actual_local_recheck_runs_selected_strategy_and_full_window_review(
    migrated_client, strategy
):
    client = migrated_client
    _, profile, inputs = prepare(client)
    response = client.post(
        f"/api/quotes/{inputs.quotes[0].quote_id}/recheck",
        json={
            "profile_id": profile["id"],
            "dialogue_strategy": strategy,
            "budget": {"max_recheck_rounds": 1, "max_format_retries": 0},
            "idempotency_key": "actual-local",
            "run_now": False,
        },
    )
    assert response.status_code == 202, response.text
    job = response.json()["data"]
    adapter = WholeAdapter()
    result = run_with_adapter(client, job["id"], adapter)
    assert result.state is JobState.COMPLETED, result.errors
    assert result.calls + result.recheck_calls == 2 and len(adapter.calls) == 2
    for call in adapter.calls:
        sent = json.loads(call["payload"]["messages"][1]["content"])
        assert (
            "".join(f["text"] for f in sent["context"])
            == inputs.canonical_text[: inputs.source_ranges[0][1]]
        )


def _recheck_strategy_creation(migrated_client, strategy):
    client = migrated_client
    data, profile, inputs = prepare(client)
    response = client.post(
        f"/api/quotes/{inputs.quotes[0].quote_id}/recheck",
        json={
            "profile_id": profile["id"],
            "dialogue_strategy": strategy,
            "idempotency_key": "local-strategy",
            "budget": {"max_recheck_rounds": 1},
            "run_now": False,
        },
    )
    assert response.status_code == 202, response.text
    job = response.json()["data"]
    assert job["calls"] == 0 and job["kind"] == "RECHECK"
    scope = job["range"]
    assert [scope["start_cp"], scope["end_cp"]] == list(inputs.source_ranges[0])
    if strategy == "legacy":
        assert "output_protocol" not in scope and "context_policy" not in scope
    else:
        assert scope["context_policy"] == (
            "context-chapter-3" if strategy.startswith("complete-blocks") else "context-chapter-1"
        )
        assert scope["output_protocol"] == "expression-production-1"
        assert scope.get("auxiliary_protocol") == (
            "expression-auxiliary-isolation-1" if "-isolated" in strategy else None
        )
        assert (scope.get("review_protocol") == "expression-evidence-review-1") == (
            strategy.endswith("-review")
        )
        assert scope.get("identity_feedback_protocol") == (
            "identity-feedback-1" if strategy == "complete-blocks-isolated-feedback-review" else None
        )
    assert (
        client.post(
            f"/api/quotes/{inputs.quotes[0].quote_id}/recheck",
            json={
                "profile_id": profile["id"],
                "dialogue_strategy": "unknown",
                "idempotency_key": "invalid-local",
                "run_now": False,
            },
        ).status_code
        == 422
    )
