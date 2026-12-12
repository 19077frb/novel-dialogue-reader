"""Round trip an original book through the public EPUB endpoints."""

import io
import json
import zipfile


def export_book(client, data, **options):
    response = client.post(
        f"/api/books/{data['book_id']}/exports/preview",
        json={
            "visibility_policy": "reread",
            "style": {"preset": "color_and_label"},
            **options,
        },
    )
    assert response.status_code == 200, response.text
    snapshot = response.json()["data"]["snapshot_id"]
    response = client.post(
        f"/api/books/{data['book_id']}/exports",
        json={
            "snapshot_id": snapshot,
            "format": "epub",
            "style": {"preset": "color_and_label"},
            "idempotency_key": snapshot,
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["data"]["state"] == "COMPLETED", response.text
    artifact = response.json()["data"]
    response = client.get(f"/api/exports/{artifact['id']}/download")
    assert response.status_code == 200
    ledger = manifest(response.content)["identity_ledger"]
    assert artifact["validation"]["identity_ledger"] == {
        "characters": len(ledger["characters"]),
        "omitted": ledger["omitted_characters"],
    }
    return response.content


def reimport(client, raw):
    response = client.post(
        "/api/books/import",
        files={
            "file": ("restored.epub", raw, "application/epub+zip"),
        },
    )
    assert response.status_code == 202, response.text
    return response.json()["data"]


def manifest(raw):
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        return json.loads(archive.read("OEBPS/annotations.json"))
