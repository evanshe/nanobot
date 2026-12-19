"""Project synthetic model metadata through the actual Python outbound owner."""
import asyncio
import json
import sys
from types import SimpleNamespace

from nanobot.bus.outbound_events import TurnModelUpdatedEvent
from nanobot.webui.outbound_delivery import WebUIOutboundDelivery


async def main():
    rows = []

    async def fanout(_recipients, payload, *, label):
        rows.append(payload)

    owner = SimpleNamespace(
        _transport=SimpleNamespace(webui_recipients=lambda _audience: (object(),)),
        _fanout=fanout,
    )
    for value in json.load(sys.stdin):
        if value.pop("runtime", False):
            await WebUIOutboundDelivery._send_runtime_model_updated(
                owner, value["model"], value.get("model_preset"),
            )
        else:
            await WebUIOutboundDelivery._send_turn_model_updated(
                owner, "synthetic-chat", TurnModelUpdatedEvent(**value),
            )
    print(json.dumps(rows))


asyncio.run(main())
