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
    CommandResultEvent,
    ProgressEvent,
    StreamDeltaEvent,
    StreamedResponseEvent,
    StreamEndEvent,
)
from nanobot.bus.queue import MessageBus
from nanobot.channels.base import BaseChannel
from nanobot.channels.connect import ChannelConnectError, ChannelConnector, ManagedChannelConnector
from nanobot.channels.contracts import channel_instance_specs, channel_runtime_name
from nanobot.channels.manager import ChannelManager
from nanobot.channels.registry import load_channel_plugin
from nanobot.channels.validation import validate_channel_config
from nanobot.config.home import set_home_path
from nanobot.config.loader import load_config, set_config_path
from nanobot.config.network import NetworkConfig
from nanobot.events import AgentEvent, ContextCompactionEvent
from nanobot.pairing.events import PairingChanged
from nanobot.pairing.store import enable_shared_process_lock
from nanobot.utils.helpers import _write_text_atomic  # pyright: ignore[reportPrivateUsage]

MAX_FRAME = 8 * 1024 * 1024


class ChannelPipe(MessageBus):
    def __init__(self, output: TextIO) -> None:
        super().__init__()
        self.output = output
        self.sequence = 0
        self.acks: dict[int, asyncio.Future[None]] = {}
        self.transcripts: dict[int, asyncio.Future[str]] = {}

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

    async def transcribe_audio(self, file_path: str | Path) -> str:
        if len(self.transcripts) >= 4:
            return ""
        self.sequence += 1
        identifier = self.sequence
        result = asyncio.get_running_loop().create_future()
        self.transcripts[identifier] = result
        try:
            self.write("transcribe", id=identifier, path=str(file_path))
            return await asyncio.wait_for(result, 75)
        except TimeoutError:
            return ""
        finally:
            self.transcripts.pop(identifier, None)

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
    os.umask(0o077)
    set_home_path(root)
    # SDK-specific credential refreshes never mutate the parent config.
    adapter_config = root / f".channel-{name}.json"
    set_config_path(adapter_config)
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
    instances = channel_instance_specs(plugin, section, enabled_only=True)
    cls = plugin.load_channel_class() if instances else None
    network = NetworkConfig(proxy=first["proxy"])
    workspace = Path(first["workspace"])
    _write_text_atomic(
        adapter_config,
        json.dumps({
            "channels": {name: section}, "agents": {"defaults": {"workspace": str(workspace)}},
            "network": network.model_dump(mode="json", by_alias=True),
            "tools": {"webuiAllowLocalServiceAccess": True},
        }),
    )
    bus = ChannelPipe(output)
    channels: dict[str, BaseChannel] = {}
    failed: dict[str, str] = {}
    for instance in instances:
        assert cls is not None
        runtime_name = channel_runtime_name(plugin, instance.instance_id)
        values = instance.config
        options: dict[str, Any] = {}
        if cls.uses_shared_proxy:
            if (values.get("useProxy") or values.get("use_proxy")) and not network.proxy:
                failed[runtime_name] = "failed"
                continue
            options["network"] = network
        if name == "matrix":
            options.update(restrict_to_workspace=True, workspace=workspace)
        if name == "weixin":
            options["restrict_endpoints"] = True
        try:
            channel = cls(values, bus, **options)
        except Exception:
            failed[runtime_name] = "failed"
            continue
        channel.name = runtime_name
        channel.transcribe_audio = bus.transcribe_audio
        global_policy = first["policy"]
        progress, hints = channel.progress_transport_defaults() or (
            global_policy["sendProgress"], global_policy["sendToolHints"],
        )
        # These two operations are shared with the Python channel manager, which keeps its own queue.
        channel.send_progress = ChannelManager._resolve_bool_override(values, "send_progress", progress)  # pyright: ignore[reportPrivateUsage]
        channel.send_tool_hints = ChannelManager._resolve_bool_override(values, "send_tool_hints", hints)  # pyright: ignore[reportPrivateUsage]
        channel.show_reasoning = ChannelManager._resolve_bool_override(values, "show_reasoning", global_policy["showReasoning"])  # pyright: ignore[reportPrivateUsage]
        notice = ChannelManager._resolve_bool_override(channel.config, "show_compaction_notices", global_policy["showCompactionNotices"])  # pyright: ignore[reportPrivateUsage]
        channel.show_compaction_notices = ChannelManager._resolve_bool_override(values, "show_compaction_notices", notice)  # pyright: ignore[reportPrivateUsage]
        channel.tool_hint_max_length = first["toolHintMaxLength"]
        channels[runtime_name] = channel

    starts = {name: asyncio.create_task(channel.start()) for name, channel in channels.items()}
    sends: set[asyncio.Task[None]] = set()

    connectors: dict[str, ChannelConnector] = {}

    def connect_pending() -> bool:
        connector = connectors.get(name)
        return isinstance(connector, ManagedChannelConnector) and connector.has_pending_work

    async def report_status() -> None:
        previous = None
        while True:
            status = {
                **failed,
                **{key: ("failed" if starts[key].done() and (starts[key].cancelled() or starts[key].exception() is not None or not channel.is_running) else "running" if channel.is_running else "starting")
                for key, channel in channels.items()},
            }
            projection = (status, connect_pending())
            if projection != previous:
                bus.write("status", states=status, connecting=projection[1])
                previous = projection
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
                elif kind == "command_result":
                    message["event"] = CommandResultEvent(
                        command=raw["command"], parts=({"text": message["content"]},),
                        outcome=raw.get("outcome"), switched_preset=raw.get("switchedPreset"),
                    )
                elif kind == "stream_delta":
                    message["event"] = StreamDeltaEvent(content=message["content"], stream_id=raw.get("streamId"))
                elif kind == "stream_end":
                    message["event"] = StreamEndEvent(content=message["content"], stream_id=raw.get("streamId"), resuming=bool(raw.get("resuming")), merge_next=bool(raw.get("mergeNext")))
                elif kind == "streamed_response":
                    message["event"] = StreamedResponseEvent()
                elif kind == "context_compaction":
                    message["event"] = ContextCompactionEvent(
                        compaction_id=raw["compactionId"], phase=raw["phase"],
                        notify=bool(raw.get("notify")), reason=raw.get("reason"),
                    )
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

    control_lock = asyncio.Lock()
    controls: set[asyncio.Task[None]] = set()

    async def control(frame: dict[str, Any]) -> None:
        identifier = frame["id"]
        try:
            async with control_lock:
                args = frame["payload"]
                if frame["kind"] == "validate":
                    result = await asyncio.to_thread(
                        validate_channel_config, name, args.get("values"), instance_id=args["instance_id"],
                    )
                elif not first.get("connect"):
                    raise ChannelConnectError("Channel sign-in requires an explicit grant", status=403)
                else:
                    connector = connectors.get(name)
                    if connector is None:
                        if name == "weixin":
                            from nanobot.channels.weixin.connect import WeixinConnectStore

                            connector = WeixinConnectStore(restrict_endpoints=True)
                        else:
                            connector = plugin.load_connector()
                        connectors[name] = connector
                    params = {
                        key: [str(value).lower() if isinstance(value, bool) else value]
                        for key, value in args.items()
                        if key not in {"channel", "action"} and isinstance(value, (str, bool))
                    }
                    result = await connector.handle(args["action"], params)
                    if result.get("status") == "succeeded":
                        result["private_config"] = getattr(load_config().channels, name, None)
                bus.write("control_result", id=identifier, result=result, connecting=connect_pending())
        except ChannelConnectError as error:
            bus.write("control_result", id=identifier, status=error.status, error="Channel sign-in could not complete")
        except Exception:
            bus.write("control_result", id=identifier, status=503, error="Channel management is unavailable")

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
            elif kind == "transcribed":
                transcript = bus.transcripts.get(frame["id"])
                if transcript is not None and not transcript.done():
                    value = frame.get("text")
                    transcript.set_result(value if isinstance(value, str) else "")
            elif kind in {"validate", "connect"}:
                if len(controls) >= 4:
                    bus.write("control_result", id=frame["id"], status=429, error="Channel management is busy")
                    continue
                task = asyncio.create_task(control(frame))
                controls.add(task)
                task.add_done_callback(controls.discard)
            elif kind == "send":
                if len(sends) >= 32:
                    bus.write("delivered", id=frame["id"], outcome="unavailable")
                    continue
                task = asyncio.create_task(deliver(frame))
                sends.add(task)
                task.add_done_callback(sends.discard)
    finally:
        status_task.cancel()
        for pending in [*starts.values(), *sends, *controls]:
            pending.cancel()
        await asyncio.gather(*(channel.stop() for channel in channels.values()), return_exceptions=True)
        await asyncio.gather(status_task, *starts.values(), *sends, *controls, return_exceptions=True)
        connector = connectors.get(name)
        if isinstance(connector, ManagedChannelConnector):
            await connector.close()


def main() -> None:
    # The native SDKs may write to stdout. Use a separate descriptor for JSON.
    with os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8") as output:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        asyncio.run(run(output, sys.argv[1], Path(sys.argv[2])))


if __name__ == "__main__":
    main()
