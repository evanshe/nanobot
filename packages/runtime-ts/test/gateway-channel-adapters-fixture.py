"""Loopback SDK substitutes for the real bundled adapters and worker protocol."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx

from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.channels.base import BaseChannel
from nanobot.channels.registry import load_channel_class
from nanobot.cli.typescript_channel_transport import main


def install_sdk_fixture(name: str, origin: str) -> None:
    if name == "mochat":
        return  # This fixture uses its actual localhost Socket.IO and REST paths.
    adapter = load_channel_class(name)

    def record(channel: BaseChannel, destination: str, text: str, metadata: Any = None) -> None:
        httpx.post(
            origin + "/sdk/outbound",
            json={"channel": channel.name, "destination": destination, "text": text, "metadata": metadata},
            timeout=2,
        ).raise_for_status()

    async def send(channel: BaseChannel, message: OutboundMessage) -> None:
        await asyncio.to_thread(record, channel, message.chat_id, message.content, message.metadata)

    async def start(channel: Any) -> None:
        channel._running = True
        if name == "telegram":
            async def telegram_send(**kwargs: Any) -> Any:
                route = kwargs.get("message_thread_id")
                await asyncio.to_thread(record, channel, str(kwargs["chat_id"]), kwargs["text"], route)
                return SimpleNamespace(message_id=987)
            async def ignored(*_args: Any, **_kwargs: Any) -> None:
                pass
            channel._app = SimpleNamespace(bot=SimpleNamespace(
                send_message=telegram_send, set_message_reaction=ignored, send_chat_action=ignored,
            ), running=True)
            channel._app_ready.set()
        elif name == "discord":
            from discord import Intents

            from nanobot.channels.discord.runtime import DiscordBotClient

            channel._client = DiscordBotClient(channel, intents=Intents.default())
            channel._client.is_ready = lambda: True
        elif name == "feishu":
            channel._client = SimpleNamespace()
            def feishu_create(_type: str, destination: str, _kind: str, content: str) -> bool:
                record(channel, destination, content)
                return True
            def feishu_reply(message_id: str, _kind: str, content: str, **_kwargs: Any) -> bool:
                record(channel, message_id, content, {"thread": True})
                return True
            channel._send_message_sync = feishu_create
            channel._reply_message_sync = feishu_reply

        async with httpx.AsyncClient(timeout=5) as client:
            while channel._running:
                response = await client.get(origin + "/sdk/inbound", params={"channel": channel.name})
                event = response.json()
                if event is None:
                    await asyncio.Event().wait()
                    return
                text, identifier = event["content"], event["id"]
                sender = event.get("sender", 42)
                if name == "telegram":
                    from telegram import Update
                    update = Update.de_json({
                        "update_id": identifier,
                        "message": {"message_id": identifier, "date": 1785000000,
                                    "chat": {"id": 42, "type": "private", "first_name": "Synthetic"},
                                    "from": {"id": sender, "is_bot": False, "first_name": "Synthetic"},
                                    "text": text},
                    }, channel._app.bot)
                    await channel._process_message_update(update)
                elif name == "discord":
                    from nanobot.channels.discord.tests.test_discord_channel import _make_message
                    message = _make_message(author_id=sender, channel_id=456, content=text, message_id=identifier, guild_id=123)
                    async def discord_send(**kwargs: Any) -> None:
                        await asyncio.to_thread(record, channel, str(message.channel.id), kwargs["content"])
                    message.channel.send = discord_send
                    await channel._client.on_message(message)
                elif name == "feishu":
                    from nanobot.channels.feishu.tests.test_feishu_reply import _make_feishu_event
                    await channel._on_message(_make_feishu_event(
                        message_id=f"om_{identifier}", chat_id="oc_shared", chat_type="group",
                        content=json.dumps({"text": text}), sender_open_id="ou_synthetic" if sender == 42 else "ou_denied",
                        root_id="om_shared_topic",
                    ))
                else:
                    # The fixture replaces the SDK/session receiver after the
                    # adapter's platform authorization. Routing and model work
                    # still cross the actual worker pipe.
                    await channel.bus.publish_inbound(InboundMessage(
                        channel=channel.name, sender_id="fixture-user", chat_id="fixture-chat",
                        content=text, metadata={"message_id": f"id-{identifier}"},
                    ))

    async def stop(channel: Any) -> None:
        channel._running = False

    adapter.start = start
    adapter.stop = stop
    if name not in {"telegram", "discord", "feishu"}:
        adapter.send = send


if __name__ == "__main__":
    _, origin, name, root = sys.argv
    install_sdk_fixture(name, origin)
    sys.argv = [str(Path(__file__)), name, root]
    main()
