"""Resolve generation/session identity with the actual Python runtime resolver."""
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
from nanobot.config.loader import load_config, resolve_config_env_vars
from nanobot.providers.factory import _resolve_fallback_presets, build_provider_snapshot
from nanobot.utils.llm_runtime import runtime_from_provider_snapshot


async def main():
    args = json.load(sys.stdin)
    results = []
    with patch.dict(os.environ, {}, clear=True), patch("nanobot.providers.factory.make_provider", return_value=object()):
        config = resolve_config_env_vars(load_config(Path(args["path"])))
        resolver = ModelRuntimeResolver(
            runtime_from_provider_snapshot(build_provider_snapshot(config)),
            model_presets=configured_model_presets(config),
            preset_snapshot_loader=lambda name: build_provider_snapshot(config, preset_name=name),
        )
        loop = SimpleNamespace(runtime_resolver=resolver, llm_runtime=resolver.current)
        loop._resolve_session_runtime = MethodType(AgentLoop._resolve_session_runtime, loop)
        for metadata in args["metadata"]:
            try:
                runtime = await AgentLoop.runtime_for_session(
                    loop, SimpleNamespace(metadata=metadata), recover_removed=False,
                )
                generation = runtime.generation
                result = {"modelName": runtime.model, "maxTokens": generation.max_tokens, "temperature": generation.temperature, "contextWindowTokens": runtime.context_window_tokens, "modelPreset": runtime.model_preset, **({"reasoningEffort": generation.reasoning_effort} if generation.reasoning_effort is not None else {})}
                if args.get("chain"):
                    preset = config.resolve_preset(runtime.model_preset)
                    candidates = [{**result, "contextWindowTokens": preset.context_window_tokens, "provider": config.get_provider_name(preset=preset), "preset": runtime.model_preset or "", "supportsImages": preset.supports_images}]
                    for raw, fallback in zip(config.agents.defaults.fallback_models, _resolve_fallback_presets(config, preset), strict=True):
                        selected = raw if isinstance(raw, str) else None
                        candidates.append({"modelName": fallback.model, "maxTokens": fallback.max_tokens, "temperature": fallback.temperature, "contextWindowTokens": fallback.context_window_tokens, "modelPreset": selected, "provider": config.get_provider_name(preset=fallback), "preset": selected or "", "supportsImages": fallback.supports_images, **({"reasoningEffort": fallback.reasoning_effort} if fallback.reasoning_effort is not None else {})})
                    result["candidates"] = candidates
                results.append(result)
            except (ValueError, KeyError):
                results.append({"status": 400})
    print(json.dumps(results))


asyncio.run(main())
