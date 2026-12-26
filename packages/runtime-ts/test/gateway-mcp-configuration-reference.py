"""Actual MCP configuration/metadata owners; synthetic roots and no execution/network."""
import hashlib
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.home import set_home_path
from nanobot.config.loader import save_config
from nanobot.config.schema import Config
from nanobot.webui.mcp_presets_api import (
    McpPresetError,
    custom_mcp_action,
    mcp_presets_action,
    mcp_presets_payload,
)
from nanobot.webui.settings_contracts import MutationParams

args = json.load(sys.stdin)
results = []
for case in args["cases"]:
    root = Path(case["root"])
    root.mkdir(parents=True, exist_ok=True)
    set_home_path(root)
    with patch.dict(os.environ, {"PATH": "", "HOME": str(root), "NANOBOT_HOME": str(root), **case.get("environment", {})}, clear=True), patch("socket.getaddrinfo", side_effect=AssertionError("network forbidden")), patch("socket.socket.connect", side_effect=AssertionError("network forbidden")), patch("subprocess.Popen", side_effect=AssertionError("execution forbidden")):
        path = root / "config.json"
        config = Config.model_validate(case["config"])
        save_config(config, path)
        if "credentials" in case:
            auth = root / "auth"
            auth.mkdir(exist_ok=True)
            (auth / "mcp.json").write_text(json.dumps(case["credentials"]))
        if case.get("managed"):
            managed = root / "mcp" / case["managed"]
            managed.mkdir(parents=True, exist_ok=True)
            (managed / "synthetic-owned-file").write_text("synthetic managed data")
            config.tools.mcp_servers[case["managed"]].cwd = str(managed)
            save_config(config, path)
        if "installed" in case:
            (root / "cli-apps").mkdir(exist_ok=True)
            (root / "cli-apps" / "installed.json").write_text(json.dumps(case["installed"]))
        for plugin in case.get("markers", []):
            marker = root / "plugin-data" / hashlib.sha256(str(config.workspace_path).encode()).hexdigest()[:12] / plugin["name"] / "enabled"
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text(plugin["value"])
        before = path.read_text()
        try:
            action = case.get("action")
            if action is None:
                result = mcp_presets_payload(config_path=path)
            else:
                handler = custom_mcp_action if action in {"custom", "import", "import-cursor", "tools"} else mcp_presets_action
                result = handler(action, MutationParams(case["payload"]), config_path=path)
            saved = Config.model_validate_json(path.read_text())
            results.append({"status": 200, "result": result, "servers": {name: value.model_dump(by_alias=True) for name, value in saved.tools.mcp_servers.items()}, "unchanged": path.read_text() == before})
        except McpPresetError as error:
            results.append({"status": error.status, "error": error.message, "unchanged": path.read_text() == before})
print(json.dumps(results))
