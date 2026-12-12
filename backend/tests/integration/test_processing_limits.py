"""Verify the actual processing payload, recovery and accounting without network access."""

import json

import pytest
from sqlalchemy import select
from tests.integration.test_sourced_roster_jobs import response

from fixtures.api import import_sample
from ndr.jobs.service import processing_snapshot
from ndr.llm.adapters.chat_completions import ChatCompletionsAdapter
from ndr.llm.errors import ProviderError, ProviderErrorKind
from ndr.storage.models import BookCharacter, InferenceRun, Job, ModelProfile


@pytest.fixture
def flash(migrated_client, monkeypatch):
    client = migrated_client
    profile = client.post("/api/model-profiles", json={
        "name": "fixture", "protocol": "chat-completions-compatible",
        "base_url": "https://api.deepseek.com/v1", "model": "deepseek-flash",
        "credential_mode": "none", "params": {"thinking": {"type": "enabled"}},
    }).json()["data"]
    book = import_sample(client, "第一章\n林舟说：「早上好。」", filename="limits.txt")
    path = f"/api/books/{book['book_id']}/chapters"
    chapter = client.get(path).json()["data"][0]
    endpoint = f"{path}/{chapter['id']}/character-roster/analyze"
    calls = []

    async def post(adapter, payload):
        assert "timeout_seconds" not in payload
        calls.append((payload["max_tokens"], adapter._timeout))
        return {
            "choices": [{"finish_reason": "length", "message": {
                "content": "", "reasoning_content": "private test reasoning",
            }}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 2000, "total_tokens": 2050},
        }, 1

    monkeypatch.setattr(ChatCompletionsAdapter, "_post", post)
    return client, profile, endpoint, calls


@pytest.mark.parametrize("repair", [False, True])
def test_truncated_roster_stops_before_more_charges(flash, repair):
    client, profile, endpoint, calls = flash
    payload = {"profile_id": profile["id"], "idempotency_key": "once",
               "roster_repair_enabled": repair, "max_format_retries": 2}
    job = client.post(endpoint, json=payload).json()["data"]
    detail = client.get(f"/api/jobs/{job['id']}").json()["data"]
    assert calls == [(32000, 300)]
    assert detail["state"] == "PAUSED"
    assert detail["progress"]["output_truncated"] is True
    assert detail["usage"]["total_tokens"] == 2050
    assert "32,000" in detail["last_error"] and "未更新人物名单" in detail["last_error"]
    assert "private test reasoning" not in json.dumps(detail)
    assert client.post(endpoint, json=payload).json()["data"]["id"] == job["id"]
    assert len(calls) == 1
    with client.app.state.session_factory() as session:
        assert session.scalar(select(BookCharacter)) is None
        assert json.loads(session.get(ModelProfile, profile["id"]).params_json) == profile["params"]


def test_finite_roster_budget_caps_the_wire_limit(flash):
    client, profile, endpoint, calls = flash
    client.post(endpoint, json={"profile_id": profile["id"], "idempotency_key": "limited",
                                "max_input_tokens": 12000})
    assert len(calls) == 1 and 2000 <= calls[0][0] < 12000


def test_flash_defaults_follow_effective_mode_and_respect_explicit_limits(flash):
    client, profile, _, _ = flash
    settings = client.app.state.settings
    with client.app.state.session_factory() as session:
        saved = session.get(ModelProfile, profile["id"])
        assert processing_snapshot(saved, {"thinking_mode": "disabled"}, settings)["params"] == {
            "thinking": {"type": "disabled"},
        }
        saved.params_json = "{}"
        assert processing_snapshot(saved, None, settings)["params"] == {
            "max_tokens": 32000, "timeout_seconds": 300,
        }
        global_timeout = settings.model_copy(update={"llm_timeout_seconds": 45})
        assert processing_snapshot(saved, None, global_timeout)["params"] == {"max_tokens": 32000}
        saved.params_json = '{"max_tokens":8000,"timeout_seconds":25}'
        assert processing_snapshot(saved, {"reasoning_effort": "low"}, settings)["params"] == {
            "reasoning_effort": "low", "max_tokens": 8000, "timeout_seconds": 25,
        }
        saved.params_json = "{}"
        saved.base_url = "https://gateway.invalid"
        assert processing_snapshot(saved, None, settings)["params"] == {}


def test_retry_an_old_timeout_adopts_limits_once_without_rewriting_history(flash, monkeypatch):
    client, profile, endpoint, calls = flash
    client.app.state.settings.retain_completed_call_details = True
    job = client.post(endpoint, json={"profile_id": profile["id"], "idempotency_key": "old",
                                      "run_now": False}).json()["data"]
    factory = client.app.state.session_factory
    with factory() as session:
        old = session.get(Job, job["id"])
        snapshot = json.loads(old.profile_snapshot_json)
        snapshot["params"] = profile["params"]
        old.profile_snapshot_json = json.dumps(snapshot)
        session.commit()

    async def post(adapter, payload):
        calls.append((payload["max_tokens"], adapter._timeout))
        if len(calls) <= 2:
            raise ProviderError(ProviderErrorKind.TIMEOUT, "timeout")
        return {"choices": [{"message": {"content": json.dumps(response())}}]}, 1

    monkeypatch.setattr(ChatCompletionsAdapter, "_post", post)
    path = f"/api/jobs/{job['id']}"
    client.post(f"{path}/run")
    assert client.get(path).json()["data"]["state"] == "NEEDS_RECONCILIATION"
    with factory() as session:
        session.get(ModelProfile, profile["id"]).params_json = json.dumps({
            **profile["params"], "max_tokens": 24000,
        })
        session.commit()
    first = {"action": "retry", "expected_calls": 1}
    assert client.post(f"{path}/reconcile", json=first).status_code == 200
    assert client.post(f"{path}/reconcile", json=first).status_code == 409
    assert calls == [(2000, 30), (24000, 300)]
    assert client.post(f"{path}/reconcile", json={**first, "expected_calls": 2}).status_code == 200
    detail = client.get(path).json()["data"]
    assert detail["state"] == "COMPLETED" and detail["calls"] == len(calls) == 3
    with factory() as session:
        original = session.scalar(select(InferenceRun).where(
            InferenceRun.job_id == job["id"],
        ).order_by(InferenceRun.created_at))
        assert json.loads(original.profile_snapshot_json) == snapshot
