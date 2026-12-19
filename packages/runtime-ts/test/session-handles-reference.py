"""Actual Python handle normalization/allocation and synthetic SQLite owner reference."""
import asyncio
import json
import sys
from pathlib import Path

from nanobot.session.manager import SessionManager
from nanobot.session.session_handles import (
    allocate_session_handles,
    normalize_session_handle,
    session_handle_for_name,
)
from nanobot.session.types import SessionTypes


async def main():
    args = json.load(sys.stdin)
    normalized = []
    for value in args["names"]:
        try:
            normalized.append({"name": normalize_session_handle(value)})
        except ValueError as error:
            normalized.append({"error": str(error)})
    plans = []
    for rows in args["cases"]:
        names, updates = allocate_session_handles(rows, SessionTypes())
        plans.append({"names": names, "updates": updates, "handles": {key: session_handle_for_name(key, name).public_payload() for key, name in names.items()}})
    root = Path(args["root"])
    workspace = root / "workspace"
    workspace.mkdir(parents=True)
    sessions = SessionManager(workspace, sessions_root=root / "sessions")
    try:
        for row in args["ownerRows"]:
            await sessions.state.update_metadata(row["key"], row["metadata"], create_if_missing=True)
        names = await sessions.state.ensure_session_handles()
        stored = [await sessions.state.read_metadata(row["key"]) for row in args["ownerRows"]]
        print(json.dumps({"normalized": normalized, "plans": plans, "owner": {"names": names, "metadata": {row["key"]: row["metadata"] for row in stored}}}))
    finally:
        await sessions.state.aclose()


asyncio.run(main())
