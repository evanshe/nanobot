"""Actual raw MemoryStore formatting and checkpoint bounds in byte-fallback mode."""
import json
import socket
import sys
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from nanobot.agent.memory import MemoryArchiver, MemoryStore


class FixedClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz)


args = json.load(sys.stdin)
results = []
with patch("nanobot.agent.memory.datetime", FixedClock), patch("nanobot.utils.helpers._get_token_encoding", return_value=None), patch.object(socket.socket, "connect", side_effect=AssertionError("no network")), patch.object(socket, "getaddrinfo", side_effect=AssertionError("no DNS")):
    for index, case in enumerate(args["cases"]):
        store = MemoryStore(Path(args["root"]) / str(index))
        returned = store.raw_archive(case["messages"], max_chars=case["limit"], session_key="websocket:synthetic")
        private = store._build_raw_checkpoint(case["messages"], max_chars=case["limit"])
        combined = [MemoryArchiver._combine_raw_checkpoint(returned, previous_summary="previous 漢字🙂 checkpoint", max_tokens=limit) for limit in [1, 16, 17, 32, 64, 256]]
        results.append({"returned": returned, "private": private, "combined": combined, "records": store._read_entries()})
print(json.dumps(results, ensure_ascii=False))
