"""Real source release discovery over real localhost HTTP, preserving original URL validation."""
import asyncio
import json
import sys
from pathlib import Path
from unittest.mock import patch

from packaging.tags import Tag
from release_local_transport import LocalReleaseTransport

import nanobot
import nanobot.cli.typescript_installation as installation_owner
import nanobot.webui.version_check as version_owner
from nanobot.release_feed import ReleaseFeed

args = json.load(sys.stdin)
channel_root = Path(args["channelRoot"])
catalog = json.loads((Path(__file__).parents[1] / "src/gateway/feature-catalog.json").read_text())


async def run():
    observation = installation_owner.inspect_typescript_installation({item["row"]["name"]: item["dependencies"] for item in catalog})
    if "tags" in args:
        observation["supported_tags"] = args["tags"]
    if "python_version" in args:
        observation["python_version"] = args["python_version"]
    tags = [Tag(*tag.split("-")) for tag in observation["supported_tags"]]
    outcomes = []
    with patch.object(version_owner, "ReleaseFeed", lambda directory: ReleaseFeed(directory, transport=LocalReleaseTransport(args["origin"]), python_version=observation["python_version"], supported_tags=tags)):
        for _ in range(args.get("repeats", 1)):
            try:
                outcomes.append({"result": await version_owner.check_for_update()})
            except (ValueError, OSError):
                outcomes.append({"error": True})
    return {"installation": observation, "outcomes": outcomes}


with patch.object(nanobot, "__version__", args["current"]), patch.object(installation_owner, "__version__", args["current"]), patch("nanobot.update_channel.installation_state_dir", return_value=channel_root), patch.object(version_owner, "installation_state_dir", return_value=channel_root):
    print(json.dumps(asyncio.run(run())))
