"""Actual Python command metadata and handler with the supported TS handler registry."""
import asyncio
import json
import sys
from dataclasses import replace
from types import SimpleNamespace

from nanobot.bus.events import InboundMessage
from nanobot.command.application import BUILTIN_COMMAND_SPECS, builtin_command_palette
from nanobot.command.builtin import cmd_help
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.webui.outbound_delivery import WebUIOutboundDelivery


async def main():
    locales = json.load(sys.stdin)
    supported = {"/compact", "/new", "/stop", "/status", "/model", "/help", "/pairing"}
    specs = tuple(spec for spec in BUILTIN_COMMAND_SPECS if spec.command in supported)
    replies = []
    payloads = []
    delivery = object.__new__(WebUIOutboundDelivery)
    for locale in locales:
        msg = InboundMessage(channel="websocket", sender_id="synthetic", chat_id="synthetic", content="/help", metadata={"locale": locale, "webui": True})
        reply = await cmd_help(CommandContext(msg=msg, session=None, key="websocket:synthetic", raw="/help", args="", loop=SimpleNamespace(commands=SimpleNamespace(specs=specs))))
        payloads.append(await delivery._message_payload(replace(reply, content=message_text(reply)), None))
        replies.append({"event": {"kind": "command_result", "command": reply.event.command, "parts": list(reply.event.parts)}, "text": message_text(reply), "selection": None})
    print(json.dumps({"commands": [row for row in builtin_command_palette() if row["command"] in supported], "replies": replies, "payloads": payloads}))


asyncio.run(main())
