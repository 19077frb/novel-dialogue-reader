"""集成测试：阅读位置与阅读模式（不调用模型）。"""

from __future__ import annotations

from fastapi.testclient import TestClient

from fixtures.api import import_sample
from fixtures.epub_factory import build_epub, illustrated_front_matter

SAMPLE = (
    "第一章 雨夜\n"
    "「雨停了。」少女合上伞。\n"
    "少年没有回答，只是把外套递了过去。\n"
    "第二章 名字\n"
    "「雨停了。」少女又说了一次。\n"
)


def test_save_and_read_back_progress(migrated_client: TestClient) -> None:
    data = import_sample(migrated_client, SAMPLE)
    book_id = data["book_id"]

    response = migrated_client.put(
        f"/api/books/{book_id}/reading-progress",
        json={
            "book_version_id": data["book_version_id"],
            "read_position_cp": 20,
            "reading_mode": "reread",
            "expected_version": 1,
        },
    )
    assert response.status_code == 200, response.text
    payload = response.json()["data"]
    assert payload["read_position_cp"] == 20
    assert payload["reading_mode"] == "reread"
    assert payload["version"] == 2

    book = migrated_client.get(f"/api/books/{book_id}").json()["data"]
    assert book["read_position_cp"] == 20
    assert book["reading_mode"] == "reread"
    assert book["version"] == 2


def test_image_chapters_share_position_but_not_reading_identity(migrated_client):
    client = migrated_client
    data = client.post("/api/books/import", files={
        "file": ("volume.epub", build_epub(illustrated_front_matter()), "application/epub+zip"),
    }).json()["data"]
    url = f"/api/books/{data['book_id']}"
    chapters = client.get(f"{url}/chapters").json()["data"]
    assert [(ch["title"], ch["start_cp"]) for ch in chapters] == [
        ("封面", 0), ("插页", 0), ("第一章", 0),
    ]
    assert client.get(url).json()["data"]["last_read_chapter_title"] is None
    progress = {"book_version_id": data["book_version_id"], "read_position_cp": 0}
    for chapter in (chapters[2], chapters[1], chapters[0]):
        response = client.put(f"{url}/reading-progress", json={
            **progress, "read_position_chapter_id": chapter["id"],
        })
        assert response.json()["data"]["read_position_chapter_id"] == chapter["id"]
        for book in (client.get(url).json()["data"], client.get("/api/books").json()["data"]["items"][0]):
            assert book["last_read_chapter_title"] == chapter["title"]
            assert book["read_position_chapter_id"] == chapter["id"]
    body = chapters[2]
    at_end = client.put(f"{url}/reading-progress", json={
        **progress, "read_position_cp": body["end_cp"], "read_position_chapter_id": body["id"],
    })
    assert at_end.status_code == 200
    for cid in (chapters[0]["id"], "foreign"):
        response = client.put(f"{url}/reading-progress", json={
            **progress, "read_position_cp": 1, "read_position_chapter_id": cid,
        })
        assert response.status_code == 422
    for cp, title in ((0, "封面"), (1, "第一章")):
        client.put(f"{url}/reading-progress", json={**progress, "read_position_cp": cp})
        book = client.get(url).json()["data"]
        assert book["read_position_chapter_id"] is None
        assert book["last_read_chapter_title"] == title


def test_stale_expected_version_returns_409(migrated_client: TestClient) -> None:
    data = import_sample(migrated_client, SAMPLE)
    book_id = data["book_id"]
    body = {
        "book_version_id": data["book_version_id"],
        "read_position_cp": 5,
        "expected_version": 1,
    }
    assert migrated_client.put(f"/api/books/{book_id}/reading-progress", json=body).status_code == 200

    stale = migrated_client.put(f"/api/books/{book_id}/reading-progress", json=body)
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "VERSION_CONFLICT"
    assert stale.json()["error"]["details"]["current_version"] == 2


def test_progress_rejects_foreign_version_and_out_of_range(migrated_client: TestClient) -> None:
    first = import_sample(migrated_client, SAMPLE)
    second = import_sample(migrated_client, SAMPLE.replace("雨停了", "风停了"), filename="other.txt")

    foreign = migrated_client.put(
        f"/api/books/{first['book_id']}/reading-progress",
        json={
            "book_version_id": second["book_version_id"],
            "read_position_cp": 1,
        },
    )
    assert foreign.status_code == 422

    too_far = migrated_client.put(
        f"/api/books/{first['book_id']}/reading-progress",
        json={
            "book_version_id": first["book_version_id"],
            "read_position_cp": first["canonical_length_cp"] + 1,
        },
    )
    assert too_far.status_code == 422
    assert too_far.json()["error"]["code"] == "VALIDATION_ERROR"


def test_progress_on_unknown_book_returns_404(migrated_client: TestClient) -> None:
    response = migrated_client.put(
        "/api/books/nope/reading-progress",
        json={"book_version_id": "x", "read_position_cp": 0},
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"


def test_progress_does_not_create_jobs_or_annotations(migrated_client: TestClient) -> None:
    data = import_sample(migrated_client, SAMPLE)
    book_id = data["book_id"]
    job_id = data["job_id"]

    migrated_client.put(
        f"/api/books/{book_id}/reading-progress",
        json={"book_version_id": data["book_version_id"], "read_position_cp": 3},
    )

    # 只保存书签：不新增任务、也不产生任何识别结果。
    import_jobs = migrated_client.get(f"/api/jobs/{job_id}").json()["data"]
    assert import_jobs["kind"] == "IMPORT"
    content = migrated_client.get(f"/api/books/{book_id}/content").json()["data"]
    assert all("annotation" not in node for node in content["nodes"])
