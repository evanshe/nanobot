"""Actual installed-only CLI app read on explicit synthetic instance data."""
import asyncio
import json
import sys
from pathlib import Path

from nanobot.config.loader import set_config_path
from nanobot.webui.cli_apps_api import cli_apps_payload

args = json.load(sys.stdin)
path = Path(args["path"])
set_config_path(path)
print(json.dumps(asyncio.run(cli_apps_payload(installed_only=True, config_path=path))))
