"""Original dialogue inputs and a scripted adapter for isolated stage tests."""

import json
from copy import deepcopy

from sqlalchemy import select

from fixtures.api import create_fake_profile, import_sample
from ndr.llm.adapters.fake import FakeProviderAdapter
from ndr.llm.expression_review import REVIEW_VERSION
from ndr.storage.models import BookCharacter, BookVersion, Quote
from ndr.storage.transactions import transaction


def prepare(
    client,
    *,
    all_quotes=False,
    auxiliary=False,
    identity_feedback=False,
    text=None,
    context_policy=None,
):
    text = text or "第一章\n林舟说：「早上好。」\n许晴答：「你好。」\n顾宁点头。"
    data = import_sample(client, text, filename="stages.txt")
    profile_id = create_fake_profile(client, name="stages", model="fake")
    factory = client.app.state.session_factory
    with transaction(factory) as session:
        version = session.get(BookVersion, data["book_version_id"])
        for name in ("林舟", "许晴", "顾宁"):
            session.add(
                BookCharacter(
                    book_version_id=version.id,
                    canonical_name=name,
                    source="USER",
                    user_confirmed=True,
                )
            )
        cutoff = session.scalar(select(Quote).order_by(Quote.start_cp)).end_cp
        if all_quotes:
            cutoff = session.scalar(select(Quote).order_by(Quote.start_cp.desc())).end_cp

    def create(key):
        response = client.post(
            "/api/jobs",
            json={
                "book_id": data["book_id"],
                "profile_id": profile_id,
                "mode": "process",
                "range": {
                    "start_cp": 0,
                    "end_cp": cutoff,
                    "output_protocol": "expression-production-1",
                    "review_protocol": REVIEW_VERSION,
                    **({"context_policy": context_policy} if context_policy is not None else {}),
                    **(
                        {"identity_feedback_protocol": "identity-feedback-1"}
                        if identity_feedback
                        else {}
                    ),
                    **(
                        {"auxiliary_protocol": "expression-auxiliary-isolation-1"}
                        if auxiliary
                        else {}
                    ),
                },
                "budget": {"max_recheck_rounds": 1, "max_format_retries": 0},
                "reading_mode": "reread",
                "idempotency_key": key,
                "run_now": False,
            },
        )
        assert response.status_code == 202, response.text
        return response.json()["data"]

    return create, factory


class StageAdapter(FakeProviderAdapter):
    def __init__(self, owners, *, basis="direct", pause=None, kind="speech"):
        super().__init__()
        self.owners, self.basis, self.pause = owners, basis, pause
        self.kind = kind

    async def generate_labels(self, payload):
        self.calls.append({"payload": deepcopy(payload)})
        data = json.loads(payload["messages"][1]["content"])
        if payload.get("review_stage", "").startswith("review:"):
            assert "first" not in data and "旧候选" not in json.dumps(
                payload["messages"], ensure_ascii=False
            )
        owner = self.owners[min(len(self.calls) - 1, len(self.owners) - 1)]
        ref = next(p["id"] for p in data["candidates"] if p["name"] == owner)
        evidence = next(
            r["ref"]
            for r in data["context"]
            if r["text"].strip() and r["ref"] not in data["targets"]
        )
        result = {
            "labels": [
                {
                    "q": q,
                    "kind": self.kind,
                    "character": ref,
                    "basis": self.basis,
                    "evidence": [evidence],
                }
                for q in data["targets"]
            ],
            "breaks": [],
            "_usage": {
                "input_tokens": 10,
                "output_tokens": 20,
                "total_tokens": 30,
                "unknown": False,
            },
        }
        if self.pause and len(self.calls) == self.pause[0]:
            self.pause[1]()
        return result
