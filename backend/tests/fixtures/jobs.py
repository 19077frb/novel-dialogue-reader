"""Run the real scheduler against the test client's database with one scripted adapter."""

from fastapi.testclient import TestClient

from ndr.context.budget import BudgetPolicy
from ndr.jobs import scheduler
from ndr.llm.adapter import ProviderAdapter


def assert_rejected_character_output(client: TestClient, job_id: str, *, calls: int = 1):
    """An unusable roster or merge plan requires a new, explicitly requested analysis."""
    path = f"/api/jobs/{job_id}"
    recovery = client.get(f"{path}/recovery").json()["data"]
    assert recovery["state"] == "PAUSED" and recovery["actions"] == []
    assert "重新分析" in recovery["summary"] and "计费" in recovery["summary"]
    for action in ("resume", "run"):
        response = client.post(f"{path}/{action}").json()["data"]
        assert response["state"] == "PAUSED" and response["calls"] == 0
    detail = client.get(path).json()["data"]
    assert detail["state"] == "PAUSED" and detail["progress"]["stage"] == "output_rejected"
    assert detail["calls"] == calls and detail["last_error"]


def run_with_adapter(
    client: TestClient, job_id: str, adapter: ProviderAdapter, *, policy: BudgetPolicy | None = None
) -> scheduler.JobRunOutcome:
    state = client.app.state
    return scheduler.run_job(
        state.session_factory,
        state.settings,
        job_id=job_id,
        adapter_factory=lambda *_: adapter,
        policy=policy,
    )
