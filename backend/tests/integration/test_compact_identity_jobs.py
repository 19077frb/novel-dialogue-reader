"""Frozen new/old prompt transport through real scheduler, with fake provider."""

import json

import pytest

from integration.test_expression_pipeline import StageAdapter, prepare
from ndr.characters.prompt_catalog import IDENTITY_PROMPT_VERSION
from ndr.domain.enums import JobState
from ndr.jobs import scheduler
from ndr.llm.expression_review import ADJUDICATION_VERSION
from ndr.storage.models import Job
from ndr.storage.transactions import transaction


def test_new_job_and_independent_review_share_compact_transport(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    job_id = create("compact-reviews")["id"]
    with factory() as session:
        scope = json.loads(session.get(Job, job_id).range_json)
        assert scope["identity_prompt_version"] == IDENTITY_PROMPT_VERSION
        assert scope["adjudication_protocol"] == ADJUDICATION_VERSION

    class Observing(StageAdapter):
        async def generate_labels(self, payload):
            data = json.loads(payload["messages"][1]["content"])
            assert payload["messages"][1]["content"] == json.dumps(data, ensure_ascii=False, separators=(",", ":"))
            assert len(data["effective_identity_profiles"]) == len(data["candidates"])
            assert all("canonical_name" not in p and "description" not in p
                       for p in data["effective_identity_profiles"])
            return await super().generate_labels(payload)

    adapter = Observing(["林舟"])
    outcome = scheduler.run_job(factory, client.app.state.settings, job_id=job_id,
                                 adapter_factory=lambda *_: adapter)
    assert outcome.state is JobState.COMPLETED, outcome.errors
    assert len(adapter.calls) == 2


@pytest.mark.parametrize("version", [None, "identity-prompt-compact-1"])
def test_preexisting_job_recovery_keeps_exact_old_request(fake_provider_client, monkeypatch, version):
    client = fake_provider_client
    create, factory = prepare(client)
    job_id = create("historical-transport")["id"]
    with transaction(factory) as session:
        job = session.get(Job, job_id)
        scope = json.loads(job.range_json)
        scope.pop("adjudication_protocol")
        if version is None:
            scope.pop("identity_prompt_version")
        else:
            scope["identity_prompt_version"] = version
        job.range_json = json.dumps(scope)

    class Observing(StageAdapter):
        async def generate_labels(self, payload):
            data = json.loads(payload["messages"][1]["content"])
            assert payload["messages"][1]["content"] == json.dumps(data, ensure_ascii=False)
            assert all(("canonical_name" in p) == (version is None) for p in data["effective_identity_profiles"])
            return await super().generate_labels(payload)

    adapter = Observing(["林舟"])
    original = scheduler._apply_payload
    def fail(*args, **kwargs):
        raise RuntimeError("local finalization")
    monkeypatch.setattr(scheduler, "_apply_payload", fail)
    outcome = scheduler.run_job(factory, client.app.state.settings, job_id=job_id,
                                 adapter_factory=lambda *_: adapter)
    assert outcome.state is JobState.FAILED
    assert len(adapter.calls) == 2
    monkeypatch.setattr(scheduler, "_apply_payload", original)
    with transaction(factory) as session:
        session.get(Job, job_id).state = JobState.QUEUED
    outcome = scheduler.run_job(factory, client.app.state.settings, job_id=job_id,
                                 adapter_factory=lambda *_: adapter)
    assert outcome.state is JobState.COMPLETED, outcome.errors
    assert len(adapter.calls) == 2


def test_review_cache_separates_frozen_adjudication_and_rejects_unknown(fake_provider_client):
    client = fake_provider_client
    create, factory = prepare(client)
    adapter = StageAdapter(["林舟"])
    for key, version, calls in (("legacy", None, 2), ("new", ADJUDICATION_VERSION, 4),
                                ("replay", ADJUDICATION_VERSION, 4), ("future", "unknown", 4)):
        job_id = create(key)["id"]
        if version != ADJUDICATION_VERSION:
            with transaction(factory) as session:
                job = session.get(Job, job_id)
                scope = json.loads(job.range_json)
                if version is None:
                    scope.pop("adjudication_protocol")
                else:
                    scope["adjudication_protocol"] = version
                job.range_json = json.dumps(scope)
        result = scheduler.run_job(factory, client.app.state.settings, job_id=job_id,
                                   adapter_factory=lambda *_: adapter)
        assert result.state is (JobState.FAILED if key == "future" else JobState.COMPLETED)
        assert len(adapter.calls) == calls
