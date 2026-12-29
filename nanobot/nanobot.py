from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Mapping
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from nanobot.agent.hook import AgentHook, SDKCaptureHook
from nanobot.agent.hooks import create_file_edit_activity_hook
from nanobot.agent.loop import AgentLoop
from nanobot.agent.tools.image_generation import register_image_generation_tool
from nanobot.agent.tools.mcp import MCPProvider
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.config.runtime_owner import (
    record_python_tool_requirements,
    require_python_profile,
    require_python_storage,
    require_python_tool_dependencies,
    require_python_workspace,
)
from nanobot.config.schema import Config
from nanobot.providers.base import LLMUsage
from nanobot.sdk.clients import MemoryClient, RuntimeClient, SessionClient
from nanobot.sdk.lifecycle import SDKLifecycle
from nanobot.sdk.runtime import (
    build_process_direct_kwargs,
    ensure_single_model_selector,
)
from nanobot.sdk.streaming import RunStream, SDKStreamEmitter, SDKStreamingHook
from nanobot.sdk.types import (
    STREAM_EVENT_REASONING_COMPLETED,
    STREAM_EVENT_REASONING_DELTA,
    STREAM_EVENT_RUN_COMPLETED,
    STREAM_EVENT_RUN_FAILED,
    STREAM_EVENT_RUN_STARTED,
    STREAM_EVENT_TEXT_COMPLETED,
    STREAM_EVENT_TEXT_DELTA,
    STREAM_EVENT_TOOL_COMPLETED,
    STREAM_EVENT_TOOL_FAILED,
    STREAM_EVENT_TOOL_STARTED,
    STREAM_EVENT_TYPES,
    RunResult,
    SessionInfo,
    SessionSnapshot,
    StreamEvent,
    StreamEventType,
    result_from_response,
)
from nanobot.utils.llm_runtime import LLMRuntime

__all__ = [
    "Nanobot",
    "LLMUsage",
    "RunResult",
    "RunStream",
    "SessionInfo",
    "SessionSnapshot",
    "STREAM_EVENT_REASONING_COMPLETED",
    "STREAM_EVENT_REASONING_DELTA",
    "STREAM_EVENT_RUN_COMPLETED",
    "STREAM_EVENT_RUN_FAILED",
    "STREAM_EVENT_RUN_STARTED",
    "STREAM_EVENT_TEXT_COMPLETED",
    "STREAM_EVENT_TEXT_DELTA",
    "STREAM_EVENT_TOOL_COMPLETED",
    "STREAM_EVENT_TOOL_FAILED",
    "STREAM_EVENT_TOOL_STARTED",
    "STREAM_EVENT_TYPES",
    "StreamEvent",
    "StreamEventType",
]


class Nanobot:
    """Programmatic facade for running the nanobot agent.

    Usage::

        bot = Nanobot.from_config()
        result = await bot.run("Summarize this repo", hooks=[MyHook()])
        print(result.content)
    """

    def __init__(
        self,
        loop: AgentLoop,
        *,
        config: Config | None = None,
        mcp_provider: MCPProvider | None = None,
        _profile_access: ExitStack | None = None,
    ) -> None:
        require_python_workspace(loop.workspace)
        if _profile_access is None:
            from nanobot.config.home import get_home_path
            from nanobot.config.loader import get_config_path
            from nanobot.data_access import data_access, profile_data_paths

            selected = get_config_path()
            require_python_storage(selected, loop.workspace)
            roots = profile_data_paths(home=get_home_path(), data_dir=selected.parent,
                                       config=selected, workspace=loop.workspace)
            with ExitStack() as access:
                access.enter_context(data_access((*roots, loop.sessions.sessions_dir.absolute())))
                _profile_access = access.pop_all()
        self._profile_access = _profile_access
        self._lifecycle = SDKLifecycle()
        self._close_task: asyncio.Task[None] | None = None
        self._loop = loop
        self._config = config
        self._mcp_provider = mcp_provider
        self.sessions = SessionClient(loop, self._lifecycle)
        self.memory = MemoryClient(loop, self._lifecycle)
        self.runtime = RuntimeClient(loop, self._lifecycle)

    @classmethod
    def from_config(
        cls,
        config_path: str | Path | None = None,
        *,
        workspace: str | Path | None = None,
        model: str | None = None,
        model_preset: str | None = None,
    ) -> Nanobot:
        """Create a Nanobot instance from a config file.

        Args:
            config_path: Path to ``config.json``. Defaults to the active instance's config.
            workspace: Override the workspace directory from config.
            model: Override the instance default model.
            model_preset: Override the instance default model preset.
        """
        from nanobot.config.home import get_home_path
        from nanobot.config.loader import get_config_path, load_config, resolve_config_env_vars
        from nanobot.data_access import profile_data_access

        ensure_single_model_selector(model=model, model_preset=model_preset)
        resolved: Path | None = None
        if config_path is not None:
            resolved = Path(config_path).expanduser().resolve()
            if not resolved.exists():
                raise FileNotFoundError(f"Config not found: {resolved}")

        selected = resolved or get_config_path()
        require_python_profile(selected)
        require_python_tool_dependencies(selected)
        config: Config = resolve_config_env_vars(
            load_config(resolved),
            config_path=resolved,
        )
        if workspace is not None:
            config.agents.defaults.workspace = str(
                Path(workspace).expanduser().resolve()
            )
        if model is not None:
            config.agents.defaults.model_preset = None
            config.agents.defaults.model = model
            config.agents.defaults.provider = "auto"
        elif model_preset is not None:
            config.agents.defaults.model_preset = model_preset

        require_python_storage(
            selected,
            config.workspace_path,
            home=get_home_path(),
            data_dir=config.runtime_data_dir or selected.parent,
        )
        with ExitStack() as access:
            access.enter_context(profile_data_access(
                home=get_home_path(),
                data_dir=config.runtime_data_dir or selected.parent,
                config=selected,
                workspace=config.workspace_path,
            ))
            tools = ToolRegistry()
            register_image_generation_tool(config, tools, workspace=config.workspace_path)
            mcp_provider = MCPProvider.from_config(config, tools)
            from nanobot.goal.assembly import install_goal

            loop = AgentLoop.from_config(
                config,
                hook_factories=[create_file_edit_activity_hook],
                tool_registry=tools,
                builtin_assembly=install_goal,
            )
            record_python_tool_requirements(selected, loop.python_tool_entry_points)
            bot = cls(loop, config=config, mcp_provider=mcp_provider, _profile_access=access)
            bot._profile_access = access.pop_all()
            return bot

    async def run(
        self,
        message: str,
        *,
        session_key: str = "sdk:default",
        channel: str = "cli",
        chat_id: str = "direct",
        sender_id: str = "user",
        media: list[str] | None = None,
        ephemeral: bool = False,
        attributes: Mapping[str, Any] | None = None,
        hooks: list[AgentHook] | None = None,
        model: str | None = None,
        model_preset: str | None = None,
    ) -> RunResult:
        """Run the agent once and return the result.

        Args:
            message: The user message to process.
            session_key: Session identifier for conversation isolation.
                Different keys get independent history.
            channel: Logical channel label for runtime context.
            chat_id: Logical chat identifier for runtime context.
            sender_id: Logical sender identifier for runtime context.
            media: Optional local media paths attached to the message.
            ephemeral: If true, do not persist the turn or compact session history.
            attributes: Optional caller-owned request data exposed to context
                providers and turn-hook factories. Attributes are kept separate
                from nanobot's trusted internal message metadata.
            hooks: Optional lifecycle hooks for this run.
            model: Override the model for this run only.
            model_preset: Override the model preset for this run only.
        """
        with self._lifecycle.operation():
            capture = SDKCaptureHook()
            per_run_hooks = [capture, *(hooks or [])]
            runtime = self._loop.runtime_resolver.resolve_override(
                model=model,
                model_preset=model_preset,
                config=self._config,
            )
            kwargs = build_process_direct_kwargs(
                session_key=session_key,
                channel=channel,
                chat_id=chat_id,
                sender_id=sender_id,
                media=media,
                ephemeral=ephemeral,
                attributes=attributes,
            )
            if runtime is not None:
                kwargs["runtime"] = runtime
            if self._mcp_provider is not None:
                await self._mcp_provider.connect()
            response = await self._loop.process_direct(
                message,
                **kwargs,
                hooks=per_run_hooks,
            )

            return result_from_response(response, capture)

    async def run_streamed(
        self,
        message: str,
        *,
        session_key: str = "sdk:default",
        channel: str = "cli",
        chat_id: str = "direct",
        sender_id: str = "user",
        media: list[str] | None = None,
        ephemeral: bool = False,
        attributes: Mapping[str, Any] | None = None,
        hooks: list[AgentHook] | None = None,
        model: str | None = None,
        model_preset: str | None = None,
    ) -> RunStream:
        """Start a streamed run and return a handle for events and final result."""
        with self._lifecycle.synchronous_operation():
            override_runtime = self._loop.runtime_resolver.resolve_override(
                model=model,
                model_preset=model_preset,
                config=self._config,
            )
        queue: asyncio.Queue[StreamEvent | object] = asyncio.Queue(maxsize=256)
        emitter = SDKStreamEmitter(queue)
        stream_hook = SDKStreamingHook(emitter)
        capture = SDKCaptureHook()
        per_run_hooks = [capture, stream_hook, *(hooks or [])]
        run_started = False

        async def _emit_run_started(runtime: LLMRuntime | None = None) -> None:
            nonlocal run_started
            if run_started:
                return
            if runtime is None:
                runtime = override_runtime
            metadata: dict[str, Any] = {
                "session_key": session_key,
                "channel": channel,
                "chat_id": chat_id,
                "sender_id": sender_id,
            }
            if runtime is not None:
                metadata.update({
                    "model": runtime.model,
                    "model_preset": runtime.model_preset,
                })
            await emitter.emit(StreamEvent(
                type=STREAM_EVENT_RUN_STARTED,
                metadata=metadata,
            ))
            run_started = True

        async def _on_stream(delta: str) -> None:
            await emitter.text_delta(delta)

        async def _on_stream_end(*_args: Any, resuming: bool = False, **_kwargs: Any) -> None:
            await emitter.text_completed(resuming=resuming)

        async def _run() -> RunResult:
            kwargs = build_process_direct_kwargs(
                session_key=session_key,
                channel=channel,
                chat_id=chat_id,
                sender_id=sender_id,
                media=media,
                ephemeral=ephemeral,
                attributes=attributes,
                on_stream=_on_stream,
                on_stream_end=_on_stream_end,
            )
            kwargs["on_runtime_admitted"] = _emit_run_started
            if override_runtime is not None:
                kwargs["runtime"] = override_runtime
            try:
                if self._mcp_provider is not None:
                    await self._mcp_provider.connect()
                response = await self._loop.process_direct(
                    message,
                    **kwargs,
                    hooks=per_run_hooks,
                )
                await _emit_run_started()
                await emitter.text_completed(resuming=False, force=False)
                result = result_from_response(response, capture)
                await emitter.emit(StreamEvent(
                    type=STREAM_EVENT_RUN_COMPLETED,
                    content=result.content,
                    result=result,
                    usage=result.usage,
                    metadata=dict(result.metadata),
                ))
                await emitter.close()
                return result
            except Exception as exc:
                await _emit_run_started()
                await emitter.emit(StreamEvent(
                    type=STREAM_EVENT_RUN_FAILED,
                    error=str(exc),
                    metadata={"exception_type": type(exc).__name__},
                ))
                await emitter.close()
                raise

        with self._lifecycle.synchronous_operation():
            task = asyncio.create_task(_run())
            self._lifecycle.track(task)
            return RunStream(task, queue)

    async def stream(
        self,
        message: str,
        *,
        session_key: str = "sdk:default",
        channel: str = "cli",
        chat_id: str = "direct",
        sender_id: str = "user",
        media: list[str] | None = None,
        ephemeral: bool = False,
        attributes: Mapping[str, Any] | None = None,
        hooks: list[AgentHook] | None = None,
        model: str | None = None,
        model_preset: str | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Stream events for one agent turn."""
        run = await self.run_streamed(
            message,
            session_key=session_key,
            channel=channel,
            chat_id=chat_id,
            sender_id=sender_id,
            media=media,
            ephemeral=ephemeral,
            attributes=attributes,
            hooks=hooks,
            model=model,
            model_preset=model_preset,
        )
        try:
            async for event in run.stream_events():
                yield event
            await run.wait()
        finally:
            if not run.done:
                await run.aclose()

    async def aclose(self) -> None:
        """Stop SDK operations before releasing runtime resources and profile ownership."""
        operations = self._lifecycle.request_close()
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(operations))
        await asyncio.shield(self._close_task)

    async def _close(
        self, operations: tuple[tuple[asyncio.Task[Any], asyncio.Future[None]], ...],
    ) -> None:
        for task, _ in operations:
            if not task.cancelling():
                task.cancel()
        await asyncio.gather(*(finished for _, finished in operations))
        try:
            await self._loop.aclose()
        finally:
            try:
                if self._mcp_provider is not None:
                    await self._mcp_provider.aclose()
            finally:
                self._profile_access.close()

    async def __aenter__(self) -> Nanobot:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()
