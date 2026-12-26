"""Run real marketplace read/install owners against authenticated localhost fixture data."""
import asyncio
import json
import shutil
import socket
import sys
from pathlib import Path
from unittest.mock import patch

import httpx
from marketplace_local_transport import LocalMarketplaceTransport

from nanobot.webui import skills_marketplace as marketplace
from nanobot.webui.http_utils import is_local_browser_request

args = json.load(sys.stdin)
connect = socket.socket.connect


def local_connect(self, address):
    if self.family in {socket.AF_INET, socket.AF_INET6} and address[0] not in {"127.0.0.1", "::1"}:
        raise AssertionError("marketplace fixture attempted external network")
    return connect(self, address)



def client():
    return httpx.AsyncClient(transport=LocalMarketplaceTransport(args["origin"]), follow_redirects=False, timeout=10)


async def run():
    root = Path(args["workspace"])
    out = []
    for value in args.get("reads", []):
        try:
            kind = value["kind"]
            if kind == "search":
                result = await marketplace.search_marketplace_skills(value["query"], root, provider=value.get("provider", "all"))
            elif kind == "trending":
                result = await marketplace.trending_marketplace_skills(root, provider=value.get("provider", "all"))
            else:
                result = await marketplace.marketplace_skill_trends(value.get("ids", []))
            out.append({"status": 200, "body": result})
        except marketplace.SkillsMarketplaceError as error:
            out.append({"status": error.status, "body": {"error": error.message}})
    for value in args.get("installs", []):
        try:
            result = await marketplace.install_marketplace_skill(value.get("source", ""), value["skill"], root, provider=value.get("provider", "skillhub"), version=value.get("version", ""))
            out.append({"status": 200, "body": result})
        except marketplace.SkillsMarketplaceError as error:
            out.append({"status": error.status, "body": {"error": error.message}})
    return out


if "local_browser" in args:
    class Connection:
        remote_address = None

    values = []
    for value in args["local_browser"]:
        connection = Connection()
        connection.remote_address = (value["peer"], 1234)
        values.append(is_local_browser_request(connection, value["headers"]))
    print(json.dumps(values))
else:
    original_which = shutil.which
    with patch.object(socket.socket, "connect", local_connect), patch.object(marketplace, "_skills_client", client), patch.object(marketplace, "_skillhub_client", client), patch.object(marketplace.shutil, "which", lambda name: None if name == "npx" and args.get("no_npx") else original_which(name)):
        print(json.dumps(asyncio.run(run())))
