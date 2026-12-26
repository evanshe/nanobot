"""Export immutable, unconfigured MCP preset metadata without profiles or network."""
import argparse
import json
import os
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

from nanobot.webui.mcp_presets import MCP_PRESETS
from nanobot.webui.mcp_presets_api import _preset_payload, attach_mcp_runtime_snapshot

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
with patch.dict(os.environ, {}, clear=True):
    value = attach_mcp_runtime_snapshot({
        "presets": [_preset_payload(preset, {}) for preset in MCP_PRESETS],
        "plugin_server_icons": {}, "proxy_configured": False, "installed_count": 0,
    }, None)
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/settings-mcp-catalog.json"
for destination, data in [(path, value), (path.with_name("settings-mcp-fields.json"), {preset.name: [asdict(field) for field in preset.fields] for preset in MCP_PRESETS}), (path.with_name("settings-mcp-configs.json"), {preset.name: preset.server.model_dump(by_alias=True) if preset.server else None for preset in MCP_PRESETS})]:
    encoded = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    if args.check:
        if destination.read_text() != encoded:
            raise SystemExit("MCP metadata catalog is stale")
    else:
        destination.write_text(encoded)
