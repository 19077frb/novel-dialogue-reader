"""Original text and illustrations only. No external calls or shared library."""

import json
from uuid import uuid4

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from fixtures.api import create_fake_profile, import_sample
from fixtures.corrections import annotations_of, quote_ids, run_deterministic_job
from fixtures.database import session_scope
from fixtures.epub_factory import build_epub, illustrated_front_matter, ruby_and_image_spec
from fixtures.epub_transfer import export_book, reimport
from ndr.characters.facts import CharacterIdentityFact, read_identity_records
from ndr.domain.enums import CharacterRosterStatus, CharacterSource, JobKind, JobState
from ndr.storage.history import share_history
from ndr.storage.models import (
    Annotation,
    Book,
    BookCharacter,
    BookVersion,
    Chapter,
    ChapterCharacterRoster,
    Job,
    Quote,
    SpeakerGroup,
)
from ndr.storage.transactions import transaction


def _payload(*books):
    return {"title": "沿海列车合卷", "request_id": str(uuid4()), "volumes": [
        {key: b[key] for key in ("book_id", "book_version_id")} for b in books
    ]}


def _url(book):
    return f"/api/books/{book['book_id']}"


def _merge(client, payload):
    response = client.post("/api/books/merge", json=payload)
    assert response.status_code == 200, response.text
    return response.json()["data"]


def _upload(client, *entries, key=None, titles=None):
    return client.post(
        "/api/books/merge-files",
        data={"title": "沿海列车合卷", "request_id": key or str(uuid4()), "titles": titles or []},
        files=[("files", entry) for entry in entries],
    )


def _chapters(client, book):
    return client.get(f"{_url(book)}/chapters").json()["data"]


def _nodes(client, book, chapter):
    return client.get(f"{_url(book)}/content", params={"chapter_id": chapter["id"]}).json()["data"]["nodes"]


def _progress(client, book, chapter, cp):
    assert client.put(f"{_url(book)}/reading-progress", json={
        "book_version_id": book["book_version_id"], "read_position_chapter_id": chapter["id"],
        "read_position_cp": cp,
    }).status_code == 200


def test_shelf_preserves_exact_progress_and_independent_files(migrated_client):
    client = migrated_client
    text = "第一章 海\n「去看海。」\n第二章 风\n「海风！」"
    a = import_sample(client, text)
    raw = build_epub(illustrated_front_matter())
    b = client.post("/api/books/import", files={"file": ("b.epub", raw)}).json()["data"]
    _progress(client, b, _chapters(client, b)[1], 0)
    _progress(client, a, _chapters(client, a)[1], text.index("海风"))
    mark = client.post(f"{_url(a)}/bookmarks", json={
        "book_version_id": a["book_version_id"], "chapter_id": _chapters(client, a)[0]["id"],
        "position_cp": text.index("去看"), "note": "要重读",
    })
    assert mark.status_code == 201, mark.text
    originals = [client.get(_url(source)).json()["data"] for source in (a, b)]
    payload = _payload(a, b)
    merged = _merge(client, payload)
    assert merged["reading_positions"] == 2 and merged["copied_bookmarks"] == 1
    assert _merge(client, payload) == {**merged, "reused": True}
    assert client.post("/api/books/merge", json={**payload, "title": "另一本"}).status_code == 409
    assert [client.get(_url(source)).json()["data"] for source in (a, b)] == originals
    book = client.get(_url(merged)).json()["data"]
    assert book["format"] == "SET" and book["read_position_version_id"] is None
    chapters = _chapters(client, merged)
    assert len(chapters) == 5 and chapters[3]["title"].endswith("插页")
    marks = client.get(f"{_url(merged)}/bookmarks").json()["data"]["items"]
    assert {(m["chapter_id"], m["position_cp"]) for m in marks} == {
        (chapters[0]["id"], text.index("去看")), (chapters[1]["id"], text.index("海风")),
        (chapters[3]["id"], len(text) + 2),
    }
    assert [m["note"] for m in marks].count("要重读") == 1
    for source in (a, b):
        assert client.delete(_url(source)).status_code == 204
    image = _nodes(client, merged, chapters[3])[0]["payload"]["resource_id"]
    assert client.get(f"{_url(merged)}/resources/{image}").content == illustrated_front_matter().resources["a.png"]
    assert _nodes(client, merged, chapters[1])[-1]["text"] == "「海风！」"
    assert client.delete(_url(merged)).status_code == 204


def test_local_mixed_volumes_isolate_images_and_rebase_ruby(migrated_client):
    client = migrated_client
    entries = [
        ("序章.txt", "第一章 港口\n「向前。」😀".encode()),
        ("沿海1.epub", build_epub(illustrated_front_matter())),
        ("沿海2.epub", build_epub(ruby_and_image_spec())),
    ]
    key = str(uuid4())
    response = _upload(client, *entries, key=key, titles=["序", "上册", "下册"])
    assert response.status_code == 200, response.text
    merged = response.json()["data"]
    assert _upload(client, *entries, key=key, titles=["序", "上册", "下册"]).json()["data"]["reused"]
    assert len(client.get("/api/books").json()["data"]["items"]) == 1
    version = client.get(_url(merged)).json()["data"]["active_version"]
    assert [n["title"] for n in version["toc"] if not n["parent_id"]] == ["序", "上册", "下册"]
    chapters = _chapters(client, merged)
    marks = client.get(f"{_url(merged)}/bookmarks").json()["data"]["items"]
    assert [(m["volume_number"], m["chapter_id"]) for m in marks] == [
        (n, chapters[i]["id"]) for n, i in enumerate((0, 1, 4), 1)
    ]
    assert merged["reading_positions"] == 0
    assert chapters[1]["filter_title"] == "封面"
    nodes = [n for chapter in chapters for n in _nodes(client, merged, chapter)]
    images = [n["payload"]["resource_id"] for n in nodes if n["node_type"] == "image"]
    assert len(set(images)) == 2
    assert len({client.get(f"{_url(merged)}/resources/{image}").content for image in images}) == 2
    ruby = next(n for n in nodes if n["payload"].get("ruby"))
    annotation = ruby["payload"]["ruby"][0]
    start = annotation["start_cp"] - ruby["start_cp"]
    end = annotation["end_cp"] - ruby["start_cp"]
    assert ruby["text"][start:end] == annotation["base"]
    restored = reimport(client, export_book(client, merged))
    reopened = _chapters(client, restored)
    assert len(reopened) == len(chapters)
    for ch in reopened[1:3]:
        assert _nodes(client, restored, ch)[0]["node_type"] == "image"
    # The existing EPUB exporter writes only the base text, not the phonetic guide.
    body = "".join(n["text"] or "" for n in _nodes(client, restored, reopened[4]))
    assert "漢字" in body and "かん" not in body


def test_invalid_sources_leave_no_partial_book(migrated_client, migrated_settings):
    client = migrated_client
    entry = ("first.txt", "第一站。".encode())
    for bad in (entry, ("bad.epub", b"invalid"), ("empty.txt", b""), ("unknown.bin", b"abc")):
        response = _upload(client, entry, bad)
        assert response.status_code in (415, 422)
        assert "第 2 卷" in response.json()["error"]["message"]
    assert _upload(client, entry).status_code == 422
    assert not client.get("/api/books").json()["data"]["items"]
    assert not list(migrated_settings.data_dir.glob(".merge-*"))
    a, b = import_sample(client, "「海。」"), import_sample(client, "「风。」")
    bad = _payload(a, b)
    bad["volumes"][1]["book_version_id"] = a["book_version_id"]
    assert client.post("/api/books/merge", json=bad).status_code == 409
    assert client.post("/api/books/merge", json=_payload(a, a)).status_code == 422
    assert len(client.get("/api/books").json()["data"]["items"]) == 2


def test_scanner_does_not_carry_an_unclosed_quote_or_gap_into_another_volume(migrated_client):
    client = migrated_client
    a = import_sample(client, "「你好。」海岸「")
    b = import_sample(client, "。」港口「你好。」")
    merged = _merge(client, _payload(a, b))
    ids = quote_ids(client, merged["book_id"])
    assert len(ids) == 2
    assert client.post(f"{_url(merged)}/quotes/scan").status_code == 202
    assert quote_ids(client, merged["book_id"]) == ids
    assert client.get(f"{_url(merged)}/gaps").json()["data"]["items"] == []


def _processed_volume(client, settings, profile, number):
    title = f"第{number}卷"
    novel = f"第一章 车站\n小舟在第{number}站下车。\n「到啦。」\n第二章 名字\n「快来。」\n"
    volume = import_sample(client, novel, filename=f"{title}.txt")
    run_deterministic_job(settings, client, book_id=volume["book_id"], profile_id=profile,
                          key=f"volume-process-{number}")
    with session_scope(settings) as factory, transaction(factory) as session:
        version = session.get(BookVersion, volume["book_version_id"])
        chapter = session.scalar(select(Chapter).where(Chapter.book_version_id == version.id)
                                 .order_by(Chapter.ordinal))
        chapter.processing_status_override = True
        chapter.dialogue_processed = True
        first = novel.index("小舟")
        fact = CharacterIdentityFact(
            kind="name", value="小舟", visible_from_cp=first + 2,
            canonical_sha256=version.canonical_sha256, evidence_spans=((first, first + 2),),
            source="source", source_ref="test", accepted=True,
        )
        person = BookCharacter(
            book_version_id=version.id, canonical_name="小舟", source=CharacterSource.MODEL,
            temp_key="same-in-both", name_locked=True, user_confirmed=True,
            confirmation_source="manual", first_seen_cp=first,
            identity_facts_json=json.dumps([fact.model_dump(mode="json")]),
        )
        session.add(person)
        session.flush()
        history = [
            {"cp": 0, "identity": f"character:{person.id}", "name": "乘客", "description": ""},
            {"cp": len(novel), "identity": f"character:{person.id}", "name": "小舟", "description": ""},
        ]
        person.presentation_history_json = json.dumps(history)
        session.add(ChapterCharacterRoster(
            chapter_id=chapter.id, book_version_id=version.id, status=CharacterRosterStatus.CONFIRMED,
            candidates_json=json.dumps([{"temp_ref": "P1", "character_id": person.id}]),
            confirmed_character_ids_json=json.dumps([person.id]), pov_character_id=person.id,
        ))
        annotation = session.scalar(select(Annotation).join(Quote).where(Quote.chapter_id == chapter.id))
        annotation.user_locked = True
        annotation.visible_from_cp = chapter.end_cp
        group = session.get(SpeakerGroup, annotation.speaker_id)
        group.character_id = person.id
        group.canonical_name = person.canonical_name
        share_history(group, history, book_version_id=version.id)
        original_id = person.id
        quote_id = annotation.quote_id
    client.post(f"/api/quotes/{quote_id}/review-items", json={}).raise_for_status()
    _progress(client, volume, _chapters(client, volume)[0], first)
    return volume, novel, original_id


def test_processed_volumes_preserve_locks_identity_and_initial_visibility(
    fake_provider_client, migrated_settings,
):
    client = fake_provider_client
    profile = create_fake_profile(client)
    originals = [_processed_volume(client, migrated_settings, profile, i) for i in (1, 2)]
    merged = _merge(client, _payload(*(b for b, _, _ in originals)))
    assert merged["annotation_count"] == 4 and merged["character_count"] >= 2
    url = _url(merged)
    directory = client.get(f"{url}/character-directory").json()["data"]
    namesakes = [p for p in directory if p["name"] == "小舟"]
    assert {p["first_volume"] for p in namesakes} == {"第1卷", "第2卷"}
    ids = {p["character_id"] for p in namesakes}
    assert len(ids) == 2 and not ids.intersection(pid for _, _, pid in originals)
    assert all(p["name_locked"] and p["user_confirmed"] for p in namesakes)
    chapters = _chapters(client, merged)
    for (original, _, _), ch in zip(originals, chapters[::2], strict=True):
        assert ch["dialogue_processed"] and ch["processing_status_override"]
        old = _chapters(client, original)[0]
        before = annotations_of(client, original["book_id"], end_cp=old["end_cp"])
        assert before["items"][0]["label"] == "乘客"
        projection = annotations_of(client, merged["book_id"], start_cp=ch["start_cp"], end_cp=ch["end_cp"])
        assert projection["items"][0]["user_locked"]
        assert projection["items"][0]["label"] == "乘客"
    reread = annotations_of(client, merged["book_id"], reading_mode="reread")
    assert [row["label"] for row in reread["items"][::2]] == ["小舟", "小舟"]
    assert len({row["speaker_group_id"] for row in reread["items"][::2]}) == 2
    with session_scope(migrated_settings) as factory, factory() as session:
        version = session.get(BookVersion, merged["book_version_id"])
        for person_id in ids:
            person = session.get(BookCharacter, person_id)
            fact, = read_identity_records(person, version)
            assert fact.evidence_spans == ((person.first_seen_cp, person.first_seen_cp + 2),)
            roster = session.scalar(select(ChapterCharacterRoster).where(
                ChapterCharacterRoster.pov_character_id == person_id,
            ))
            assert json.loads(roster.confirmed_character_ids_json) == [person_id]
            assert json.loads(roster.candidates_json)[0]["character_id"] == person_id
            assert roster.analysis_job_id is None
        assert session.scalar(select(func.count()).select_from(Job).where(Job.book_id == merged["book_id"])) == 1
        assert not session.execute(text("PRAGMA foreign_key_check")).all()

    raw = export_book(client, merged)
    restored = reimport(client, raw)
    restored_names = client.get(f"{_url(restored)}/character-directory").json()["data"]
    assert len([p for p in restored_names if p["name"] == "小舟"]) == 2
    assert len(annotations_of(client, restored["book_id"])["items"]) == 4

    # A new app-exported file has no matching SHA in the library.
    original_epub = export_book(client, originals[0][0])
    imported = _upload(client, ("转乘.txt", "第一章 转乘\n「好。」".encode()), ("第1卷.epub", original_epub))
    assert imported.status_code == 200, imported.text
    isolated = imported.json()["data"]
    assert isolated["annotation_count"] == 2 and isolated["reading_positions"] == 0
    assert any(p["name"] == "小舟" for p in client.get(f"{_url(isolated)}/character-directory").json()["data"])

    target, source = sorted(namesakes, key=lambda row: row["first_volume"])
    response = client.post(f"{url}/character-directory/{source['character_id']}/merge", json={
        "target_character_id": target["character_id"], "expected_version": source["version"],
        "expected_target_version": target["version"], "visible_from_cp": chapters[2]["end_cp"],
    })
    assert response.status_code == 200, response.text
    after = client.get(f"{url}/character-directory").json()["data"]
    assert len([p for p in after if p["name"] == "小舟"]) == 1
    for original, _, old_id in originals:
        people = client.get(f"{_url(original)}/character-directory").json()["data"]
        assert any(person["character_id"] == old_id for person in people)

    # File selection can recover the shelf copy, including its reading position.
    result = _upload(client, ("一.txt", originals[0][1].encode()), ("二.txt", originals[1][1].encode()))
    assert result.status_code == 200, result.text
    assert result.json()["data"]["annotation_count"] == 4
    assert result.json()["data"]["reading_positions"] == 2


def test_task_conflict_rollback_and_retry(migrated_client, migrated_settings, monkeypatch):
    from ndr.ingest.volume_copy import VolumeCopy

    client = migrated_client
    a, b = import_sample(client, "「海。」"), import_sample(client, "「风。」")
    payload = _payload(a, b)
    with session_scope(migrated_settings) as factory, transaction(factory) as session:
        job = Job(book_id=b["book_id"], book_version_id=b["book_version_id"],
                  kind=JobKind.INFERENCE, state=JobState.RUNNING)
        session.add(job)
    assert client.post("/api/books/merge", json=payload).status_code == 409
    with session_scope(migrated_settings) as factory, transaction(factory) as session:
        session.get(Job, job.id).state = JobState.COMPLETED
    original = VolumeCopy.annotations

    def fail_second(self):
        if self.part.number == 2:
            raise OSError("simulated error")
        original(self)

    with monkeypatch.context() as context:
        context.setattr(VolumeCopy, "annotations", fail_second)
        failed = client.post("/api/books/merge", json=payload)
        assert failed.status_code == 422 and "第 2 卷" in failed.json()["error"]["message"]
    with session_scope(migrated_settings) as factory, factory() as session:
        assert session.scalar(select(func.count()).select_from(Book)) == 2
    assert len(list((migrated_settings.data_dir / "books").iterdir())) == 2
    assert not list(migrated_settings.data_dir.glob(".merge-*"))
    # A failure at the final commit must clean only the unpublished new directory.
    books = migrated_settings.data_dir / "books"
    before = set(books.iterdir())

    def fail_commit(self):
        assert len(set(books.iterdir()) - before) == 1
        raise PermissionError("private directory")

    with monkeypatch.context() as context:
        context.setattr(Session, "commit", fail_commit)
        failed = client.post("/api/books/merge", json=payload)
        assert failed.status_code == 503 and "private directory" not in failed.text
    with monkeypatch.context() as context:
        context.setattr("ndr.ingest.volumes.new_id", lambda: a["book_id"])
        assert client.post("/api/books/merge", json=payload).status_code == 503
    assert set(books.iterdir()) == before
    assert not _merge(client, payload)["reused"]


def test_unlisted_plates_and_nested_volumes_keep_spine_order_and_boundaries(
    migrated_client, migrated_settings,
):
    client = migrated_client
    raw = build_epub(illustrated_front_matter(title="插画集"))
    a = client.post("/api/books/import", files={"file": ("a.epub", raw)}).json()["data"]
    # A legacy directory may omit the first two stored chapters.
    with session_scope(migrated_settings) as factory, transaction(factory) as session:
        version = session.get(BookVersion, a["book_version_id"])
        version.toc_json = json.dumps(json.loads(version.toc_json)[2:])
    first = _merge(client, _payload(a, import_sample(client, "第一章 风\n「出发。」")))
    chapters = _chapters(client, first)
    toc = client.get(_url(first)).json()["data"]["active_version"]["toc"]
    assert [t["chapter_id"] for t in toc if t["parent_id"] == "volume-1"] == [
        chapter["id"] for chapter in chapters[:3]
    ]
    assert chapters[2]["filter_title"] == "第一章"
    new = _merge(client, _payload(first, import_sample(client, "第一章 晴\n「天晴了。」")))
    nested = _chapters(client, new)
    assert [ch["filter_title"] for ch in nested[:4]] == [ch["filter_title"] for ch in chapters]
    for ch in nested[3:]:
        response = client.post(f"{_url(new)}/chapter-repairs", json={
            "book_version_id": new["book_version_id"],
            "repairs": [{"chapter_id": ch["id"], "expected_title": ch["title"],
                         "title": "合在一起", "merge_previous": True}],
        })
        assert response.status_code == 422 and "跨卷" in response.json()["error"]["message"]
    marks = client.get(f"{_url(new)}/bookmarks").json()["data"]["items"]
    assert [m["volume_number"] for m in marks] == [1, 2, None, None]


def test_concurrent_replays_publish_one_snapshot(migrated_client, migrated_settings, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from ndr.ingest import volumes

    client = migrated_client
    payload = _payload(import_sample(client, "「北。」"), import_sample(client, "「南。」"))
    prepared = Barrier(2, timeout=10)
    prepare = volumes._prepare

    def simultaneous(*args):
        prepare(*args)
        prepared.wait()

    monkeypatch.setattr(volumes, "_prepare", simultaneous)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: _merge(client, payload), range(2)))
    assert {item["reused"] for item in results} == {True, False}
    assert results[0]["book_id"] == results[1]["book_id"]
    assert len(list((migrated_settings.data_dir / "books").iterdir())) == 3
    assert len(client.get("/api/books").json()["data"]["items"]) == 3
