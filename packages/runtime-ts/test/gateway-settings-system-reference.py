"""Actual settings system domain on an explicit isolated configuration."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import load_config
from nanobot.webui.settings_system import system_settings_payload

args = json.load(sys.stdin)
with patch.dict(os.environ, {}, clear=True), patch("nanobot.webui.settings_system.COMMIT", args["commit"]), patch("nanobot.webui.settings_system.sandbox_settings_status", return_value=None), patch("nanobot.webui.settings_capabilities.read_webui_default_access_mode", return_value=args["access"]):
    config = load_config(Path(args["path"]))
    result = system_settings_payload(config, config_path=Path(args["path"]), version=args["version"], include_usage=False)
# Node does not pretend to be Python or offer the unported optional sandbox checker.
result.pop("environment")
result["advanced"].pop("exec_sandbox_status")
print(json.dumps(result))
