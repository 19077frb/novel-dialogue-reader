"""Successful requests on the caller's isolated test client."""

from fastapi.testclient import TestClient

from fixtures.texts import RAIN_BOOK


def import_sample(
    client: TestClient, sample: str = RAIN_BOOK, *, filename: str = "sample.txt"
) -> dict:
    response = client.post(
        "/api/books/import",
        files={"file": (filename, sample.encode("utf-8"), "text/plain")},
    )
    assert response.status_code == 202, response.text
    return response.json()["data"]


def create_fake_profile(
    client: TestClient, *, name: str = "测试提供方", model: str = "fake-model"
) -> str:
    response = client.post(
        "/api/model-profiles",
        json={
            "name": name,
            "protocol": "fake-provider",
            "base_url": "http://127.0.0.1:1",
            "model": model,
            "credential_mode": "none",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["id"]
