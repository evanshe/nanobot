"""Seed and inspect SQLite backup data in the private cutover fixture."""

import hashlib
import json
import os
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile


def seed_wal(database: Path, key: str) -> None:
    db = sqlite3.connect(database)
    assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
    db.execute("PRAGMA wal_autocheckpoint=0")
    db.execute("UPDATE sessions SET metadata=json_set(metadata, '$.cutover_wal_fixture', 1) WHERE key=?", (key,))
    db.commit()
    # Leave the committed change in the WAL of the stopped synthetic profile.
    os._exit(0)


def verify(directory: Path, database: Path, key: str, inputs: list[str]) -> None:
    archive = directory / "data.zip"
    receipt = json.loads((directory / "receipt.json").read_bytes())
    with archive.open("rb") as stream:
        assert hashlib.file_digest(stream, "sha256").hexdigest() == receipt["archive_sha256"]
    assert archive.stat().st_size == receipt["archive_size"]
    with ZipFile(archive) as bundle, tempfile.TemporaryDirectory(dir=directory.parent) as temporary:
        manifest = json.loads(bundle.read("manifest.json"))
        entries = manifest["entries"]
        assert len(entries) == receipt["entries"] == len({item["path"] for item in entries})
        assert sum(item["size"] for item in entries) == receipt["source_bytes"]
        assert hashlib.sha256(json.dumps(manifest["sources"], sort_keys=True).encode()).hexdigest() == receipt["sources_sha256"]
        members = {Path(item["path"]): item for item in entries if item["kind"] == "file"}
        assert sorted(bundle.namelist()) == sorted(["manifest.json", *(item["member"] for item in members.values())])
        target = Path(temporary) / database.name
        for path, item in members.items():
            content = bundle.read(item["member"])
            assert len(content) == item["size"] and hashlib.sha256(content).hexdigest() == item["sha256"]
            if path.parent == database.parent and path.name in {database.name, database.name + "-wal", database.name + "-shm"}:
                (target.parent / path.name).write_bytes(content)

        profile_config = database.parents[2]
        for path in (profile_config / "config.json", profile_config / "media/fixture.txt",
                     profile_config.parent / "workspace/memory/MEMORY.md"):
            assert bundle.read(members[path]["member"]) == path.read_bytes()
        assert profile_config / "llm_usage.sqlite3" in members
        assert any(bundle.read(item["member"]) == b"column\nlegacy-record\n"
                   for path, item in members.items() if path.is_relative_to(profile_config / "media"))
        with closing(sqlite3.connect(target.as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA quick_check").fetchone() == ("ok",)
            assert db.execute("PRAGMA foreign_key_check").fetchone() is None
            assert db.execute(
                "SELECT json_extract(metadata, '$.cutover_wal_fixture') FROM sessions WHERE key=?", (key,),
            ).fetchone() == (1,)
            canonical = " ".join(row[0] for row in db.execute("SELECT record FROM messages WHERE session_key=?", (key,)))
            display = " ".join(row[0] for row in db.execute("SELECT record FROM history_entries WHERE session_key=?", (key,)))
            for text in inputs:
                assert f"reply to {text}" in canonical
                assert f"reply to {text}" in display
        wal = members.get(Path(str(database) + "-wal"))
        print(json.dumps({"sha256": receipt["archive_sha256"], "entries": len(entries), "walBytes": wal["size"] if wal else 0}))


if __name__ == "__main__":
    action, database_path, session_key, *rest = sys.argv[1:]
    if action == "seed-wal":
        seed_wal(Path(database_path), session_key)
    elif action == "verify":
        verify(Path(rest[0]), Path(database_path), session_key, rest[1:])
