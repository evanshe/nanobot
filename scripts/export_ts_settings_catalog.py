"""Export immutable Python settings metadata, never profiles or live credentials."""
import argparse
import json
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

from pydantic.alias_generators import to_camel

from nanobot.agent.tools.web import SEARCH_PROVIDER_OPTIONS
from nanobot.audio.transcription_registry import TRANSCRIPTION_PROVIDERS
from nanobot.config.schema import Config, ProviderConfig
from nanobot.providers.image_generation import get_image_gen_provider, image_gen_provider_names
from nanobot.providers.model_options import CODEX_ULTRAFAST_MODELS
from nanobot.providers.registry import PROVIDERS, create_dynamic_spec
from nanobot.webui.request_settings import (
    _PROVIDER_SECRET_KEY_SUFFIXES,
    _PROVIDER_SECRET_KEYS,
    _REDACTED_PROVIDER_SECRET,
)
from nanobot.webui.settings_models import KIMI_K3_MODELS, _provider_settings_row

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
with patch.dict("os.environ", {}, clear=True):
    config = Config()


def oauth(_spec):
    return {"configured": False, "account": None, "expires_at": None, "login_supported": False}


def provider(spec, connection):
    return {**asdict(spec), "config_key": to_camel(spec.name), "label": spec.label, "row_template": _provider_settings_row(spec.name, spec, connection, oauth)}


def nonprintable_character_class():
    ranges = []
    start = None
    for code in range(0x110001):
        if code < 0x110000 and not chr(code).isprintable():
            if start is None:
                start = code
        elif start is not None:
            first, last = f"\\u{{{start:x}}}", f"\\u{{{code - 1:x}}}"
            ranges.append(first if start == code - 1 else f"{first}-{last}")
            start = None
    return "".join(ranges)


value = {
    "providers": [provider(spec, getattr(config.providers, spec.name)) for spec in PROVIDERS],
    "dynamic": provider(create_dynamic_spec("dynamic_fixture"), ProviderConfig()),
    "search_providers": list(SEARCH_PROVIDER_OPTIONS),
    "image_providers": [{"name": name, "models": list(get_image_gen_provider(name).model_options)} for name in image_gen_provider_names()],
    "transcription_providers": [asdict(spec) for spec in TRANSCRIPTION_PROVIDERS],
    "kimi_k3_models": sorted(KIMI_K3_MODELS),
    "codex_ultrafast_models": list(CODEX_ULTRAFAST_MODELS),
    "secret_keys": sorted(_PROVIDER_SECRET_KEYS),
    "secret_suffixes": list(_PROVIDER_SECRET_KEY_SUFFIXES),
    "redacted_secret": _REDACTED_PROVIDER_SECRET,
    "model_name_nonprintable": nonprintable_character_class(),
    "decimal_zeroes": sorted({code - int(chr(code)) for code in range(0x110000) if chr(code).isdecimal()}),
    "titlecase_overrides": {chr(code): chr(code).title() for code in range(0x110000) if chr(code).title() != chr(code).upper()},
}
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/settings-catalog.json"
encoded = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("settings metadata catalog is stale")
else:
    path.write_text(encoded)
