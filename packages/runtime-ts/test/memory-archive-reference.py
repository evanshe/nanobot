"""Actual ordinary MemoryArchiver with injected responses and explicit byte fallback."""
import asyncio
import json
import socket
import sys
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from nanobot.agent.memory import MemoryArchiver, MemoryStore
from nanobot.providers.base import LLMResponse, ToolCallRequest, parse_tool_arguments


class FixedClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 1, 2, 3, 4, 5, tzinfo=tz)


class Responses:
    def __init__(self, responses):
        self.responses = responses
        self.calls = []

    async def chat_stream_with_retry(self, **kwargs):
        self.calls.append({key: value for key, value in kwargs.items() if key != "provider_context" and not (key == "reasoning_effort" and value is None)})
        item = self.responses[len(self.calls) - 1]
        if item.get("throw"):
            raise ValueError("synthetic provider failure")
        calls = [ToolCallRequest(id=call["id"], name=call["function"]["name"], arguments=parse_tool_arguments(call["function"]["arguments"])) for call in item.get("calls", [])]
        return LLMResponse(content=item.get("content"), finish_reason=item.get("finish", "stop"), tool_calls=calls, reasoning_content=item.get("reasoning"))


async def main():
    args = json.load(sys.stdin)
    results = []
    with patch("nanobot.agent.memory.datetime", FixedClock), patch("nanobot.utils.helpers._get_token_encoding", return_value=None), patch.object(socket.socket, "connect", side_effect=AssertionError("no network")), patch.object(socket, "getaddrinfo", side_effect=AssertionError("no DNS")):
        for index, case in enumerate(args["cases"]):
            store = MemoryStore(Path(args["root"]) / str(index))
            provider = Responses(case["responses"])
            archiver = MemoryArchiver(store, lambda **_kwargs: [], lambda: [])
            runtime = SimpleNamespace(provider=provider, model="synthetic-model", generation=SimpleNamespace(max_tokens=case.get("maxTokens", 4096), temperature=0.25, reasoning_effort=case.get("effort")))
            result = await archiver.archive(case["sources"], runtime=runtime, session_key="websocket:synthetic", history=case["history"], request_tools=case.get("tools", []), previous_summary=case.get("previous"), input_token_budget=case.get("budget"), fallback_max_tokens=case.get("fallbackTokens"), persist=case.get("persist", True))
            results.append({"result": result, "calls": provider.calls, "records": store._read_entries(), "counter": store._cursor_file.read_text() if store._cursor_file.exists() else None, "dream": store._dream_cursor_file.exists()})
    print(json.dumps(results, ensure_ascii=False))


asyncio.run(main())
