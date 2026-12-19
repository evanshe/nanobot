"""Apply only synthetic runtime settings to an isolated Python configuration."""
import json
import sys
from pathlib import Path

from nanobot.config.loader import load_config, save_config
from nanobot.webui.settings_contracts import WebUISettingsError
from nanobot.webui.settings_runtime import runtime_config_payload, update_runtime_config

args = json.load(sys.stdin)
config = load_config(Path(args["path"]))
try:
    changed = update_runtime_config(config, args["values"], local_browser=args.get("local_browser", False))
except WebUISettingsError as exc:
    print(json.dumps({"status": exc.status}))
else:
    if changed:
        save_config(config, Path(args["path"]))
    print(json.dumps({"changed": changed, "runtimeConfig": runtime_config_payload(config)}))
