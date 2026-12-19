"""Actual owner-serialized Python preset-reference rename on a copied synthetic database."""
import asyncio
import json
import os
import sqlite3
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.session.sqlite_store import SqliteSessionStore
from nanobot.session.state import SessionState

args = json.load(sys.stdin)


async def run():
    with patch.dict(os.environ, {}, clear=True):
        store = SqliteSessionStore(Path(args["directory"]))
        store.initialize(Path(args["workspace"]))
        state = SessionState(store)
        try:
            count = await state.rename_model_preset(args["old"], args["new"])
        finally:
            await state.aclose()
        with sqlite3.connect(store.path) as db:
            db.row_factory = sqlite3.Row
            rows = [dict(row) for row in db.execute("SELECT key,metadata,revision,generation,created_at,updated_at,title,preview,provider_state FROM sessions ORDER BY key")]
            for row in rows:
                row["metadata"] = json.loads(row["metadata"])
        print(json.dumps({"count": count, "rows": rows}))


asyncio.run(run())
