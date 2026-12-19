"""Actual Python normalization, authoritative session lookup and runtime-context projection."""
import asyncio
import json
import sys
from pathlib import Path

from nanobot.session.manager import SessionManager
from nanobot.webui.session_access import WebuiSessionAccess, session_mentions_runtime_context
from nanobot.webui.transcript import normalize_session_mentions_metadata


async def main():
    args = json.load(sys.stdin)
    root = Path(args["root"])
    workspace = root / "workspace"
    workspace.mkdir(parents=True)
    sessions = SessionManager(workspace, sessions_root=root / "state")
    try:
        for row in args["rows"]:
            await sessions.state.update_metadata(row["key"], row["metadata"], create_if_missing=True)
        access = WebuiSessionAccess(sessions)
        results = []
        for case in args["cases"]:
            mentions = await access.normalize_mentions(case["raw"], exclude_session_key=case.get("exclude"))
            context = session_mentions_runtime_context(mentions)
            results.append({"metadata": normalize_session_mentions_metadata(case["raw"]), "mentions": mentions, "context": {"source": context.source, "content": context.content} if context else None})
        print(json.dumps(results))
    finally:
        await sessions.state.aclose()


asyncio.run(main())
