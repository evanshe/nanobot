"""Isolated real Python gateway composition, without tools or background titles."""
import asyncio
import inspect
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

from nanobot.agent.loop import AgentLoop
from nanobot.agent.model_presets import configured_model_presets
from nanobot.agent.turn_delivery import TurnDeliveryFactory
from nanobot.bus.queue import MessageBus
from nanobot.channels.manager import ChannelManager
from nanobot.config.loader import save_config
from nanobot.config.schema import Config
from nanobot.providers.openai_compat_provider import OpenAICompatProvider
from nanobot.session.manager import SessionManager
from nanobot.session.webui_turns import WebuiTurnCoordinator, WebuiTurnRoutePolicy


class NoToolFixtureLoop(AgentLoop):
    def _register_default_tools(self, **_kwargs):
        """Exercise the real loop with an explicitly empty tool registry."""


def no_background(awaitable):
    assert inspect.iscoroutine(awaitable)
    awaitable.close()


async def main():
    args = json.loads(await asyncio.to_thread(sys.stdin.readline))
    base = urlsplit(args["providerBase"])
    assert base.scheme == "http" and base.hostname == "127.0.0.1"
    root = Path(args["root"]).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    workspace = root / "workspace"
    workspace.mkdir(mode=0o700, exist_ok=True)
    config_path = root / "config.json"
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "model": "synthetic-model"}},
        "modelPresets": args.get("modelPresets", {}),
        "tools": {"restrictToWorkspace": True},
        "channels": {"websocket": {"enabled": True, "host": "127.0.0.1", "port": 0, "path": "/ws", "tokenIssuePath": "/auth/token", "tokenIssueSecret": args["secret"], "websocketRequiresToken": True}},
    })
    save_config(config, config_path)
    bus = MessageBus()
    sessions = SessionManager(workspace, sessions_root=root / "state")
    provider = OpenAICompatProvider(api_key="synthetic-provider-key", api_base=args["providerBase"], default_model="synthetic-model")
    policy = WebuiTurnRoutePolicy(sessions)
    loop = NoToolFixtureLoop(bus, provider, workspace, model="synthetic-model", model_presets=configured_model_presets(config), restrict_to_workspace=True, session_manager=sessions, channels_config=config.channels, turn_delivery_factory=TurnDeliveryFactory(bus, route_policy=policy, route_admission=policy.admit))
    manager = ChannelManager(config, bus, session_manager=sessions, config_path=config_path, webui_static_dist=False)
    coordinator = WebuiTurnCoordinator(bus=bus, sessions=sessions, schedule_background=no_background)
    with coordinator.connected():
        tasks = [asyncio.create_task(loop.run()), asyncio.create_task(manager.start_all())]
        try:
            channel = manager.channels["websocket"]
            async with asyncio.timeout(10):
                while channel._server is None:
                    for task in tasks:
                        if task.done():
                            task.result()
                            raise RuntimeError("gateway stopped before listening")
                    await asyncio.sleep(0.01)
            port = channel._server.sockets[0].getsockname()[1]
            print(json.dumps({"url": f"http://127.0.0.1:{port}"}), flush=True)
            command = await asyncio.to_thread(sys.stdin.readline)
            assert not command or json.loads(command) == {"type": "shutdown"}
        finally:
            await manager.stop_all()
            loop.stop()
            await asyncio.gather(*tasks)
            await loop.aclose()
            await provider.aclose()
            await sessions.state.aclose()


asyncio.run(main())
