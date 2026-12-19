"""Resolve generation and canonical/legacy session choices with actual Python owners."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import load_config, resolve_config_env_vars
from nanobot.session.model_selection import SessionModelPreset

args = json.load(sys.stdin)
results = []
with patch.dict(os.environ, {}, clear=True):
    config = resolve_config_env_vars(load_config(Path(args["path"])))
    for metadata in args["metadata"]:
        try:
            local = SessionModelPreset.from_metadata(metadata)
            name = local.base_preset if local.base_preset is not None else config.agents.defaults.model_preset
            preset = config.resolve_preset(name)
            effort = local.overrides.reasoning_effort if local.overrides.reasoning_effort is not None else preset.reasoning_effort
            result = {"modelName": preset.model, "maxTokens": preset.max_tokens, "temperature": preset.temperature, "contextWindowTokens": preset.context_window_tokens, "modelPreset": name if name and name != "default" else None, **({"reasoningEffort": effort} if effort is not None else {})}
            if args.get("chain"):
                from nanobot.providers.factory import (
                    _resolve_fallback_presets,
                    build_provider_snapshot,
                )

                with patch("nanobot.providers.factory.make_provider", return_value=object()):
                    snapshot = build_provider_snapshot(config, preset=preset, preset_name=name)
                candidates = [{**result, "provider": "openai", "preset": result["modelPreset"] or "", "supportsImages": preset.supports_images}]
                for raw, fallback in zip(config.agents.defaults.fallback_models, _resolve_fallback_presets(config, preset), strict=True):
                    selected = raw if isinstance(raw, str) else None
                    candidates.append({"modelName": fallback.model, "maxTokens": fallback.max_tokens, "temperature": fallback.temperature, "contextWindowTokens": fallback.context_window_tokens, "modelPreset": selected, "provider": "openai", "preset": selected or "", "supportsImages": fallback.supports_images, **({"reasoningEffort": fallback.reasoning_effort} if fallback.reasoning_effort is not None else {})})
                result["contextWindowTokens"] = snapshot.context_window_tokens
                result["candidates"] = candidates
            results.append(result)
        except (ValueError, KeyError):
            results.append({"status": 400})
print(json.dumps(results))
