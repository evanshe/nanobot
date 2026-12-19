"""Exercise actual Python /model replies and selection writes in isolated SQLite."""
import asyncio
import json
import os
import sys
from pathlib import Path
from types import MethodType, SimpleNamespace
from unittest.mock import patch

from nanobot.agent.loop import AgentLoop
from nanobot.agent.model_presets import configured_model_presets
from nanobot.agent.model_runtime import ModelRuntimeResolver
from nanobot.bus.events import InboundMessage
from nanobot.command.builtin import cmd_model
from nanobot.command.results import message_text
from nanobot.command.router import CommandContext
from nanobot.config.loader import load_config, resolve_config_env_vars
from nanobot.providers.factory import build_provider_snapshot
from nanobot.session.manager import SessionManager
from nanobot.session.model_selection import SessionModelPreset
from nanobot.utils.llm_runtime import runtime_from_provider_snapshot


async def main():
    args = json.load(sys.stdin)
    results = []
    with patch.dict(os.environ, args["environment"], clear=True), patch("nanobot.providers.factory.make_provider", return_value=object()):
        config = resolve_config_env_vars(load_config(Path(args["path"])))
        resolver = ModelRuntimeResolver(
            runtime_from_provider_snapshot(build_provider_snapshot(config)),
            model_presets=configured_model_presets(config),
            preset_snapshot_loader=lambda name: build_provider_snapshot(config, preset_name=name),
        )
        for index, case in enumerate(args["cases"]):
            root = Path(args["root"]) / str(index)
            workspace = root / "workspace"
            workspace.mkdir(parents=True)
            sessions = SessionManager(workspace, sessions_root=root / "state")
            try:
                key = "websocket:synthetic-command"
                await sessions.state.update_metadata(key, case["metadata"], create_if_missing=True)
                session = await sessions.state.get(key)
                loop = SimpleNamespace(runtime_resolver=resolver, llm_runtime=resolver.current, sessions=sessions, model_presets=resolver.model_presets)
                loop._resolve_session_runtime = MethodType(AgentLoop._resolve_session_runtime, loop)
                loop.runtime_for_session = MethodType(AgentLoop.runtime_for_session, loop)
                loop.set_session_model_preset = MethodType(AgentLoop.set_session_model_preset, loop)
                msg = InboundMessage(channel="websocket", sender_id="synthetic", chat_id="synthetic-command", content="/model " + case["args"], metadata={"locale": case["locale"]})
                reply = await cmd_model(CommandContext(msg=msg, session=session, key=key, raw=msg.content.strip(), args=case["args"], loop=loop))
                event = {"kind": "command_result", "command": reply.event.command, "parts": list(reply.event.parts)}
                selection = None
                if reply.event.switched_preset is not None:
                    event["switchedPreset"] = reply.event.switched_preset
                    row = await sessions.state.read_metadata(key)
                    assert row is not None
                    current = SessionModelPreset.from_metadata(row["metadata"])
                    selection = {"basePreset": current.base_preset, "reasoningEffort": current.overrides.reasoning_effort, "codexFastMode": current.overrides.codex_fast_mode}
                results.append({"event": event, "text": message_text(reply), "selection": selection})
            finally:
                await sessions.state.aclose()
    print(json.dumps(results))


asyncio.run(main())
