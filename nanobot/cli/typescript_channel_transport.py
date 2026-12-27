"""Channel adapter process for the TypeScript gateway's private pipe protocol.

This process owns the selected SDK connection. Admission to the agent, session
storage and delivery scheduling belong to the parent runtime.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Any, TextIO

from loguru import logger

from nanobot.bus.delivery import ChannelNotReadyError, DeliveryRejectedError
from nanobot.bus.events import InboundMessage, OutboundMessage
from nanobot.bus.outbound_events import (
    ProgressEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.contracts import channel_instance_specs, channel_runtime_name
from nanobot.channels.manager import ChannelManager
from nanobot.channels.registry import load_channel_plugin
from nanobot.config.home import set_home_path
from nanobot.config.loader import set_config_path
from nanobot.events import AgentEvent
from nanobot.pairing.events import PairingChanged
from nanobot.pairing.store import enable_shared_process_lock

MAX_FRAME = 8 * 1024 * 1024


class ChannelPipe(MessageBus):
    def __init__(self, output: TextIO) -> None:
        super().__init__()
        self.output = output
        self.sequence = 0
        self.acks: dict[int, asyncio.Future[None]] = {}

    def write(self, kind: str, **payload: Any) -> None:
        line = json.dumps({"kind": kind, **payload}, default=str, ensure_ascii=True)
        if len(line) > MAX_FRAME:
            raise ValueError("Channel pipe frame exceeds capacity")
        self.output.write(line + "\n")
        self.output.flush()

    async def publish(self, event: AgentEvent) -> None:
        if isinstance(event, PairingChanged):
            self.write("pairing_changed")
        await super().publish(event)

    async def publish_inbound(self, msg: InboundMessage) -> None:
        if len(self.acks) >= 128:
            raise RuntimeError("Channel ingress capacity reached")
        self.sequence += 1
        identifier = self.sequence
        future = asyncio.get_running_loop().create_future()
        self.acks[identifier] = future
        try:
            self.write("receive", id=identifier, message=asdict(msg))
            await asyncio.wait_for(future, 15)
        finally:
            self.acks.pop(identifier, None)


async def run(output: TextIO, name: str, root: Path) -> None:
    set_home_path(root)
    set_config_path(root / "config.json")
    enable_shared_process_lock()
    reader = asyncio.StreamReader(limit=MAX_FRAME)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    first = json.loads(await reader.readline())
    section = first["config"]
    if name == "signal":
        # The SDK can read attachments only from a daemon directory owned by
        # this profile. A copied gateway never imports the host daemon store.
        section.pop("attachments_dir", None)
        section["attachmentsDir"] = str(root / "signal-attachments")
    plugin = load_channel_plugin(name)
    cls = plugin.load_channel_class()
    instances = channel_instance_specs(plugin, section, enabled_only=True)
    bus = ChannelPipe(output)
    channels: dict[str, BaseChannel] = {}
    for instance in instances:
        runtime_name = channel_runtime_name(plugin, instance.instance_id)
        channel = cls(instance.config, bus)
        channel.name = runtime_name
        values = instance.config
        global_policy = first["policy"]
        progress, hints = channel.progress_transport_defaults() or (
            global_policy["sendProgress"], global_policy["sendToolHints"],
        )
        # These two operations are shared with the Python channel manager, which keeps its own queue.
        channel.send_progress = ChannelManager._resolve_bool_override(values, "send_progress", progress)  # pyright: ignore[reportPrivateUsage]
        channel.send_tool_hints = ChannelManager._resolve_bool_override(values, "send_tool_hints", hints)  # pyright: ignore[reportPrivateUsage]
        channel.show_reasoning = ChannelManager._resolve_bool_override(values, "show_reasoning", global_policy["showReasoning"])  # pyright: ignore[reportPrivateUsage]
        channel.show_compaction_notices = ChannelManager._resolve_bool_override(values, "show_compaction_notices", global_policy["showCompactionNotices"])  # pyright: ignore[reportPrivateUsage]
        channel.tool_hint_max_length = first["toolHintMaxLength"]
        channels[runtime_name] = channel

    starts = {name: asyncio.create_task(channel.start()) for name, channel in channels.items()}
    sends: set[asyncio.Task[None]] = set()

    async def report_status() -> None:
        previous = None
        while True:
            status = {
                key: ("failed" if starts[key].done() else "running" if channel.is_running else "starting")
                for key, channel in channels.items()
            }
            if status != previous:
                bus.write("status", states=status)
                previous = status
            await asyncio.sleep(0.1)

    async def deliver(frame: dict[str, Any]) -> None:
        outcome = "unknown"
        try:
            message = frame["message"]
            channel = channels[message["channel"]]
            raw = message.pop("event", None)
            if raw:
                kind = raw["kind"]
                if kind in {"progress", "file_edit"}:
                    if raw.get("toolHint") and not channel.send_tool_hints:
                        outcome = "sent"
                        return
                    if (raw.get("reasoning") or raw.get("reasoningDelta") or raw.get("reasoningEnd")) and not channel.show_reasoning:
                        outcome = "sent"
                        return
                    if not raw.get("toolHint") and not raw.get("reasoning") and not raw.get("reasoningDelta") and not raw.get("reasoningEnd") and not channel.send_progress:
                        outcome = "sent"
                        return
                    message["event"] = ProgressEvent(
                        content=message["content"], tool_hint=bool(raw.get("toolHint")),
                        reasoning=bool(raw.get("reasoning")), reasoning_delta=bool(raw.get("reasoningDelta")),
                        reasoning_end=bool(raw.get("reasoningEnd")), stream_id=raw.get("streamId"),
                        tool_events=raw.get("toolEvents") or [], file_edit_events=raw.get("fileEditEvents") or [],
                    )
                elif kind == "stream_delta":
                    message["event"] = StreamDeltaEvent(content=message["content"], stream_id=raw.get("streamId"))
                elif kind == "stream_end":
                    message["event"] = StreamEndEvent(content=message["content"], stream_id=raw.get("streamId"), resuming=bool(raw.get("resuming")), merge_next=bool(raw.get("mergeNext")))
                elif kind == "streamed_response":
                    message["event"] = StreamedResponseEvent()
                elif kind == "context_compaction" and (not channel.show_compaction_notices or not raw.get("notify")):
                    outcome = "sent"
                    return
            outgoing = channel.prepare_tool_events(OutboundMessage(**message))
            await ChannelManager._send_once(channel, outgoing)  # pyright: ignore[reportPrivateUsage]
            outcome = "sent"
        except ChannelNotReadyError:
            outcome = "unavailable"
        except DeliveryRejectedError:
            outcome = "rejected"
        except Exception:
            logger.warning("Channel adapter could not deliver its outbound message")
        finally:
            bus.write("delivered", id=frame["id"], outcome=outcome)

    status_task = asyncio.create_task(report_status())
    try:
        while line := await reader.readline():
            frame = json.loads(line)
            kind = frame["kind"]
            if kind == "stop":
                break
            if kind == "ack":
                pending = bus.acks.get(frame["id"])
                if pending is not None and not pending.done():
                    if frame["ok"]:
                        pending.set_result(None)
                    else:
                        pending.set_exception(RuntimeError("Channel ingress unavailable"))
            elif kind == "send":
                if len(sends) >= 32:
                    bus.write("delivered", id=frame["id"], outcome="unavailable")
                    continue
                task = asyncio.create_task(deliver(frame))
                sends.add(task)
                task.add_done_callback(sends.discard)
    finally:
        status_task.cancel()
        for pending in [*starts.values(), *sends]:
            pending.cancel()
        await asyncio.gather(*(channel.stop() for channel in channels.values()), return_exceptions=True)
        await asyncio.gather(status_task, *starts.values(), *sends, return_exceptions=True)


def main() -> None:
    # The native SDKs may write to stdout. Use a separate descriptor for JSON.
    with os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8") as output:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        asyncio.run(run(output, sys.argv[1], Path(sys.argv[2])))


if __name__ == "__main__":
    main()
