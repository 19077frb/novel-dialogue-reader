"""测试夹具：导入样例 → 用**确定性** FakeProvider 生成真实标注。

与投影测试同源：FakeProvider 只在测试/演示中显式启用，且这里的
`labeling_mode="deterministic"` 是测试专用脚本（真实提供方不会走到该分支）。
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from fixtures.database import session_scope
from ndr.config import Settings
from ndr.domain.enums import JobState
from ndr.jobs.scheduler import run_job
from ndr.llm.adapters.fake import FakeProviderAdapter


def run_deterministic_job(
    settings: Settings,
    client: TestClient,
    *,
    book_id: str,
    profile_id: str,
    key: str,
    start_cp: int = 0,
    end_cp: int | None = None,
) -> str:
    """跑一次确定性任务，产生真实场景/分组/标注（不发任何网络请求）。"""

    range_payload: dict[str, int] = {"start_cp": start_cp}
    if end_cp is not None:
        range_payload["end_cp"] = end_cp
    job = client.post(
        "/api/jobs",
        json={
            "book_id": book_id,
            "profile_id": profile_id,
            "mode": "process",
            "range": range_payload,
            "idempotency_key": key,
            "run_now": False,
        },
    )
    assert job.status_code == 202, job.text
    job_id = job.json()["data"]["id"]
    with session_scope(settings) as factory:
        outcome = run_job(
            factory,
            settings,
            job_id=job_id,
            adapter_factory=lambda *_: FakeProviderAdapter(labeling_mode="deterministic"),
        )
    assert outcome.state is JobState.COMPLETED, outcome.as_dict()
    return job_id


def quote_ids(client: TestClient, book_id: str) -> list[str]:
    payload = client.get(f"/api/books/{book_id}/quotes", params={"limit": 500}).json()["data"]
    return [item["quote_id"] for item in payload["items"]]


def annotations_of(
    client: TestClient,
    book_id: str,
    *,
    start_cp: int = 0,
    end_cp: int | None = None,
    reading_mode: str = "initial",
):
    params = {"start_cp": start_cp, "reading_mode": reading_mode}
    if end_cp is not None:
        params["end_cp"] = end_cp
    response = client.get(f"/api/books/{book_id}/annotations", params=params)
    assert response.status_code == 200, response.text
    return response.json()["data"]


def annotation_state(settings: Settings, quote_id: str) -> dict:
    """当前标注的普通 dict（脱离 session 后仍可断言）。"""

    from sqlalchemy import select

    from ndr.storage.models import Annotation
    from ndr.storage.transactions import transaction

    with session_scope(settings) as factory, transaction(factory) as session:
        row = session.execute(
            select(Annotation).where(Annotation.quote_id == quote_id)
        ).scalar_one()
        return {
            "id": row.id,
            "version": row.version,
            "scene_id": row.scene_id,
            "kind": row.kind.value,
            "assignment": row.assignment.value if row.assignment else None,
            "basis": row.basis.value if row.basis else None,
            "speaker_id": row.speaker_id,
            "status": row.status.value,
            "source": row.source.value,
            "stale": row.stale,
            "user_locked": row.user_locked,
        }


def scene_state(settings: Settings, scene_id: str) -> dict:
    from ndr.storage.models import Scene
    from ndr.storage.transactions import transaction

    with session_scope(settings) as factory, transaction(factory) as session:
        row = session.get(Scene, scene_id)
        assert row is not None
        return {
            "id": row.id,
            "status": row.status.value,
            "start_cp": row.start_cp,
            "end_cp": row.end_cp,
            "version": row.version,
        }


def scene_groups(settings: Settings, scene_id: str) -> dict[str, str]:
    """scene 内的 group_id → 展示编号。"""

    from sqlalchemy import select

    from ndr.storage.models import SpeakerGroup
    from ndr.storage.transactions import transaction

    with session_scope(settings) as factory, transaction(factory) as session:
        return {
            row.id: row.display_label
            for row in session.execute(
                select(SpeakerGroup).where(SpeakerGroup.scene_id == scene_id)
            ).scalars()
        }


def count_rows(settings: Settings, model) -> int:  # noqa: ANN001
    from sqlalchemy import select

    from ndr.storage.transactions import transaction

    with session_scope(settings) as factory, transaction(factory) as session:
        return len(list(session.execute(select(model)).scalars()))
