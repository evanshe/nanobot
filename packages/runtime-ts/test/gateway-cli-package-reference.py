"""Actual CLI package references and tokenization; no app/package execution or network."""
import asyncio
import json
import shlex
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.cli.typescript_installation import inspect_typescript_installation
from nanobot.config.loader import set_config_path
from nanobot.webui.cli_apps_api import cli_apps_payload

args = json.load(sys.stdin)
path = Path(args["path"])
set_config_path(path)
catalog = json.loads((Path(__file__).parents[1] / "src/gateway/feature-catalog.json").read_text())
installation = inspect_typescript_installation({item["row"]["name"]: item["dependencies"] for item in catalog})
tokens = []
for command in args["commands"]:
    try:
        tokens.append(shlex.split(command))
    except ValueError:
        tokens.append(None)
with patch("nanobot.webui.cli_apps_api._start_catalog_refresh", side_effect=AssertionError("fresh metadata fixture must not refresh")):
    payload = asyncio.run(cli_apps_payload(installed_only=args.get("installed_only", False), config_path=path))
print(json.dumps({"installation": installation, "payload": payload, "tokens": tokens}))
