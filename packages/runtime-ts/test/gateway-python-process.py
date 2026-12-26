"""Isolated real Python gateway composition, with only explicitly selected file tools."""
import asyncio
import inspect
import json
import socket
import sys
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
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
    network_guards = ExitStack()
    denied_network = []
    if args.get("denyExternalNetwork"):
        original_connect = socket.socket.connect
        original_connect_ex = socket.socket.connect_ex
        original_resolve = socket.getaddrinfo

        def checked_address(connection, address):
            if connection.family in (socket.AF_INET, socket.AF_INET6) and address[0] not in {"127.0.0.1", "::1", "localhost"}:
                denied_network.append("connect")
                raise OSError("external network is disabled in this isolated fixture")

        def guarded_connect(connection, address):
            checked_address(connection, address)
            return original_connect(connection, address)

        def guarded_connect_ex(connection, address):
            checked_address(connection, address)
            return original_connect_ex(connection, address)

        def guarded_resolve(host, *positional, **keywords):
            if host not in {None, "127.0.0.1", "::1", "localhost", b"127.0.0.1", b"::1", b"localhost"}:
                denied_network.append("resolve")
                raise socket.gaierror("external DNS is disabled in this isolated fixture")
            return original_resolve(host, *positional, **keywords)

        network_guards.enter_context(patch.object(socket.socket, "connect", guarded_connect))
        network_guards.enter_context(patch.object(socket.socket, "connect_ex", guarded_connect_ex))
        network_guards.enter_context(patch.object(socket, "getaddrinfo", guarded_resolve))
    base = urlsplit(args["providerBase"])
    assert base.scheme == "http" and base.hostname == "127.0.0.1"
    root = Path(args["root"]).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    workspace = root / "workspace"
    workspace.mkdir(mode=0o700, exist_ok=True)
    config_path = root / "config.json"
    if args.get("mcpConfiguration") or args.get("installationMetadata") or args.get("marketplaceOrigin"):
        from nanobot.config.home import set_home_path
        from nanobot.config.loader import set_config_path

        set_home_path(root)
        set_config_path(config_path)
    if args.get("marketplaceOrigin"):
        import httpx
        from marketplace_local_transport import LocalMarketplaceTransport

        def marketplace_client():
            return httpx.AsyncClient(transport=LocalMarketplaceTransport(args["marketplaceOrigin"]), follow_redirects=False, timeout=10)

        network_guards.enter_context(patch("nanobot.webui.skills_marketplace._skills_client", marketplace_client))
        network_guards.enter_context(patch("nanobot.webui.skills_marketplace._skillhub_client", marketplace_client))
    if args.get("cliCatalogSources"):
        from nanobot.apps.cli.service import _CATALOG_SOURCES

        sources = tuple((name, url, raw, required) for (name, _, raw, required), url in zip(_CATALOG_SOURCES, args["cliCatalogSources"], strict=True))
        assert all(urlsplit(url).scheme == "http" and urlsplit(url).hostname == "127.0.0.1" for _, url, _, _ in sources)
        network_guards.enter_context(patch("nanobot.apps.cli.service._CATALOG_SOURCES", sources))
    if args.get("releaseMetadataOrigin"):
        from release_local_transport import LocalReleaseTransport

        from nanobot.release_feed import ReleaseFeed

        origin = args["releaseMetadataOrigin"]
        network_guards.enter_context(patch("nanobot.webui.version_check.ReleaseFeed", lambda directory: ReleaseFeed(directory, transport=LocalReleaseTransport(origin))))
    config = Config.model_validate({
        "agents": {"defaults": {"workspace": str(workspace), "model": "synthetic-model"}},
        "modelPresets": args.get("modelPresets", {}),
        "providers": args.get("providers", {}),
        "transcription": args.get("transcription", {}),
        "tools": {"restrictToWorkspace": True},
        "channels": {"websocket": {"enabled": True, "host": "127.0.0.1", "port": 0, "path": "/ws", "tokenIssuePath": "/auth/token", "tokenIssueSecret": args["secret"], "websocketRequiresToken": True}},
    })
    save_config(config, config_path)
    bus = MessageBus()
    sessions = SessionManager(workspace, sessions_root=root / "state")
    provider = OpenAICompatProvider(api_key="synthetic-provider-key", api_base=args["providerBase"], default_model="synthetic-model")
    if args.get("pairingStore"):
        network_guards.enter_context(patch("nanobot.pairing.store._store_path", return_value=root / "pairing.json"))
    if args.get("usageLedger"):
        from nanobot.llm_usage import record_llm_call

        network_guards.enter_context(patch("nanobot.llm_usage.service.llm_usage_store_path", return_value=root / "llm_usage.sqlite3"))
        provider.set_llm_call_observer(record_llm_call)
    policy = WebuiTurnRoutePolicy(sessions)
    file_hooks = None
    if args.get("fileTools"):
        from nanobot.agent.hooks import create_file_edit_activity_hook

        file_hooks = [create_file_edit_activity_hook]

    loop = NoToolFixtureLoop(bus, provider, workspace, model="synthetic-model", model_presets=configured_model_presets(config), restrict_to_workspace=True, session_manager=sessions, channels_config=config.channels, turn_delivery_factory=TurnDeliveryFactory(bus, route_policy=policy, route_admission=policy.admit), hook_factories=file_hooks)
    if args.get("fileTools"):
        from nanobot.agent.tools.filesystem import EditFileTool, ReadFileTool, WriteFileTool

        for tool_type in (ReadFileTool, WriteFileTool, EditFileTool):
            loop.tools.register(tool_type(workspace=workspace, allowed_dir=workspace, restrict_to_workspace=True))
    cron = None
    triggers = None
    if args.get("automationRecords"):
        from nanobot.cron.service import CronService
        from nanobot.triggers.local_store import LocalTriggerStore

        records = args["automationRecords"]
        cron_path = root / "cron" / "jobs.json"
        cron_path.parent.mkdir(mode=0o700, exist_ok=True)
        cron_path.write_text(json.dumps({"version": 1, "jobs": records["jobs"]}), encoding="utf-8")
        triggers = LocalTriggerStore(workspace)
        triggers.root.mkdir(mode=0o700, exist_ok=True)
        triggers.store_path.write_text(json.dumps({"version": 1, "triggers": records["triggers"]}), encoding="utf-8")
        for value in records["sessions"]:
            session = sessions.get_or_create(value["key"])
            session.metadata.update(value["metadata"])
            session.add_message("user", "Browser synthetic reminder context")
            sessions.save(session)
        cron = CronService(cron_path)
    manager = ChannelManager(config, bus, session_manager=sessions, config_path=config_path, webui_static_dist=False, cron_service=cron, local_trigger_store=triggers)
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
            network_guards.close()
            if args.get("denyExternalNetwork"):
                print(json.dumps({"event": "network_summary", "denied": len(denied_network), "external_sends": 0}), flush=True)


asyncio.run(main())
