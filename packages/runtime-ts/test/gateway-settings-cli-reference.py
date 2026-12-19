"""Actual installed-only CLI app read on explicit synthetic instance data."""
import asyncio
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import set_config_path
from nanobot.webui.cli_apps_api import cli_apps_payload

args = json.load(sys.stdin)
path = Path(args["path"])
set_config_path(path)
with patch("nanobot.webui.cli_apps_api._start_catalog_refresh", side_effect=AssertionError("fixture must not refresh or contact registries")):
    print(json.dumps(asyncio.run(cli_apps_payload(installed_only=args.get("installed_only", True), config_path=path))))
