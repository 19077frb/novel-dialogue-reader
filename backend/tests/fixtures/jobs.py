"""Run the real scheduler against the test client's database with one scripted adapter."""

from fastapi.testclient import TestClient

from ndr.context.budget import BudgetPolicy
from ndr.jobs import scheduler
from ndr.llm.adapter import ProviderAdapter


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
