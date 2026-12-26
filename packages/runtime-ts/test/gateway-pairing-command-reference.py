"""Actual pairing command and private store, isolated from any configured channel."""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from nanobot.bus.events import InboundMessage
from nanobot.command.builtin import cmd_pairing
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext


async def main():
    request = json.load(sys.stdin)
    path = Path(request["store"])
    replies = []
    for case in request["cases"]:
        path.write_text(json.dumps(case["initial"]))
        notices = []
        msg = InboundMessage(channel="websocket", sender_id="synthetic", chat_id="synthetic", content="/pairing " + case["args"], metadata={"locale": case["locale"], "webui": True})
        with patch("nanobot.pairing.store._store_path", return_value=path), patch("nanobot.pairing.store.time.time", return_value=request["now"]):
            reply = await cmd_pairing(CommandContext(msg=msg, session=None, key="websocket:synthetic", raw=msg.content, args=case["args"], loop=SimpleNamespace(bus=SimpleNamespace(publish_nowait=lambda event: notices.append(type(event).__name__)))))
        replies.append({"prepared": {"event": {"kind": "command_result", "command": reply.event.command, "parts": list(reply.event.parts)}, "text": message_text(reply), "selection": None}, "state": json.loads(path.read_text()), "notices": len(notices)})
    print(json.dumps(replies))


asyncio.run(main())
