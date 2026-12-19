"""Actual Python status handler with isolated captured owner facts and no network."""
import asyncio
import json
import socket
import sys
from types import SimpleNamespace
from unittest.mock import patch

from nanobot.bus.events import InboundMessage
from nanobot.command.builtin import cmd_status
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.session.manager import Session


async def main():
    cases = json.load(sys.stdin)
    replies = []
    for case in cases:
        session = Session(key="websocket:synthetic", messages=case["messages"], metadata=case["metadata"], last_consolidated=case["lastArchived"])

        async def project_history(_key, _operation, snapshot=case["captured"]):
            return snapshot

        def estimate(_session, *, runtime, value=case["estimate"]):
            if value == "error":
                raise ValueError("synthetic unavailable counter")
            return value, None

        tasks = [SimpleNamespace(done=lambda: False) for _ in range(case["active"])]
        loop = SimpleNamespace(sessions=SimpleNamespace(state=SimpleNamespace(project_history=project_history)), consolidator=SimpleNamespace(estimate_session_prompt_tokens=estimate), web_config=SimpleNamespace(search=SimpleNamespace(provider=case["provider"], api_key=None)), _active_tasks={session.key: tasks}, subagents=SimpleNamespace(get_running_count_by_session=lambda _key: 0), _start_time=case["startedAt"] / 1000)
        msg = InboundMessage(channel="websocket", sender_id="synthetic", chat_id="synthetic", content="/status", metadata={"locale": case["locale"]})
        with patch("time.time", return_value=case["now"] / 1000), patch.object(socket.socket, "connect", side_effect=AssertionError("no network permitted")), patch.dict("os.environ", {}, clear=True):
            reply = await cmd_status(CommandContext(msg=msg, session=session, key=session.key, raw="/status", loop=loop, runtime=SimpleNamespace(model="synthetic-model", context_window_tokens=case["window"])))
        replies.append({"event": {"kind": "command_result", "command": reply.event.command, "parts": list(reply.event.parts)}, "text": message_text(reply), "selection": None})
    print(json.dumps(replies))


asyncio.run(main())
