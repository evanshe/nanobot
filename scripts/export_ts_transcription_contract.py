"""Export immutable audio ingress/provider contracts; never inspect profiles."""
import argparse
import json
import os
from pathlib import Path
from unittest.mock import patch

from pydantic.alias_generators import to_camel

from nanobot.audio.transcription import _AUDIO_MIME_ALLOWED
from nanobot.audio.transcription_registry import TRANSCRIPTION_PROVIDERS
from nanobot.providers.registry import find_by_name
from nanobot.providers.transcription import _audio_format, _audio_mime_type
from nanobot.utils.media_decode import media_destination

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
providers = []
for spec in TRANSCRIPTION_PROVIDERS:
    registered = find_by_name(spec.name)
    protocols = {"OpenAITranscriptionProvider": "multipart", "GroqTranscriptionProvider": "multipart", "OpenRouterTranscriptionProvider": "json", "XiaomiMiMoTranscriptionProvider": "chat", "StepFunTranscriptionProvider": "sse", "AssemblyAITranscriptionProvider": "poll"}
    base_env = {"OpenAITranscriptionProvider": "OPENAI_TRANSCRIPTION_BASE_URL", "GroqTranscriptionProvider": "GROQ_BASE_URL", "OpenRouterTranscriptionProvider": "OPENROUTER_BASE_URL", "XiaomiMiMoTranscriptionProvider": "MIMO_API_BASE", "AssemblyAITranscriptionProvider": "ASSEMBLYAI_BASE_URL"}
    adapter_name = spec.adapter.rsplit(":", 1)[1]
    with patch.dict(os.environ, {}, clear=True):
        adapter = spec.load_adapter()(api_key="synthetic-contract-key")
    env_keys = (["SILICONFLOW_API_KEY"] if spec.name == "siliconflow" else []) + ([registered.env_key] if registered and registered.env_key else [])
    providers.append({"name": spec.name, "aliases": spec.aliases, "default_model": spec.default_model, "config_key": to_camel(spec.name), "default_api_base": registered.default_api_base if registered else "", "env_keys": list(dict.fromkeys(env_keys)), "protocol": protocols[adapter_name], "base_env": base_env.get(adapter_name, ""), "default_url": getattr(adapter, "api_url", None) or adapter.transcript_url})

mimes = {}
for mime in sorted(_AUDIO_MIME_ALLOWED):
    path = media_destination(Path("/synthetic"), mime)
    suffix = path.suffix.lower().lstrip(".")
    mimes[mime] = {"extension": path.suffix, "request_mime": _audio_mime_type(path), "format": _audio_format(path), "stepfun_format": suffix if suffix in {"ogg", "mp3", "wav", "pcm"} else "wav"}
encoded = json.dumps({"providers": providers, "mimes": mimes}, ensure_ascii=False, indent=2) + "\n"
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/audio/transcription-contract.json"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("transcription-contract.json is stale")
else:
    path.write_text(encoded)
