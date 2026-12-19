"""Persist the last complete transcript per session in SQLite."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path


def _check_session(session: str) -> None:
    if not session.strip():
        raise ValueError("会话名不能为空")


class Store:
    def __init__(self, path: Path) -> None:
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS sessions "
                "(session TEXT PRIMARY KEY, transcript TEXT NOT NULL)"
            )

    def load(self, session: str) -> list[dict]:
        _check_session(session)
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                "SELECT transcript FROM sessions WHERE session = ?", (session,)
            ).fetchone()
        return [] if row is None else json.loads(row[0])

    def save(self, session: str, messages: list[dict]) -> None:
        _check_session(session)
        transcript = json.dumps(messages, ensure_ascii=False, allow_nan=False)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT INTO sessions(session, transcript) VALUES (?, ?) "
                "ON CONFLICT(session) DO UPDATE SET transcript = excluded.transcript",
                (session, transcript),
            )
