"""Actual source background CLI catalogue refresh against explicit localhost feeds."""
import asyncio
import json
import socket
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.apps.cli.service import _CATALOG_SOURCES
from nanobot.config.loader import set_config_path
from nanobot.webui import cli_apps_api

args = json.load(sys.stdin)
path = Path(args["path"])
set_config_path(path)
connect = socket.socket.connect


def local_connect(self, address):
    if self.family in {socket.AF_INET, socket.AF_INET6} and address[0] not in {"127.0.0.1", "::1"}:
        raise AssertionError("source CLI fixture attempted external network")
    return connect(self, address)


async def run():
    first = await cli_apps_api.cli_apps_payload(config_path=path)
    await cli_apps_api._catalog_refresh_task
    second = await cli_apps_api.cli_apps_payload(config_path=path)
    return {"first": first, "second": second}


sources = tuple((name, url, raw, required) for (name, _, raw, required), url in zip(_CATALOG_SOURCES, args["sources"], strict=True))
with patch("nanobot.apps.cli.service._CATALOG_SOURCES", sources), patch.object(socket.socket, "connect", local_connect):
    print(json.dumps(asyncio.run(run())))
