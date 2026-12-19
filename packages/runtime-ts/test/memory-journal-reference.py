"""Actual isolated Python MemoryStore appends, without Dream, tools or network."""
import json
import socket
import sys
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from nanobot.agent.memory import MemoryStore


class FixedClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz)


args = json.load(sys.stdin)
results = []
with patch("nanobot.agent.memory.datetime", FixedClock), patch.object(socket.socket, "connect", side_effect=AssertionError("no network")), patch.object(socket, "getaddrinfo", side_effect=AssertionError("no DNS")):
    for index, case in enumerate(args["cases"]):
        workspace = Path(args["root"]) / str(index)
        memory = workspace / "memory"
        memory.mkdir(parents=True)
        if case["history"] is not None:
            (memory / "history.jsonl").write_text(case["history"], encoding="utf-8")
        if case["counter"] is not None:
            (memory / ".cursor").write_text(case["counter"], encoding="utf-8")
        store = MemoryStore(workspace)
        appended = []
        for entry in args["entries"]:
            cursor = store.append_history(entry["text"], max_chars=entry.get("limit"), session_key=entry.get("key"))
            appended.append({"cursor": cursor, "record": store._read_entries()[-1]})
        results.append({"appended": appended, "counter": (memory / ".cursor").read_text(), "dream": (memory / ".dream_cursor").exists(), "git": (workspace / ".git").exists()})
print(json.dumps(results, ensure_ascii=False))
