"""Actual pending-store and WebUI projection with an explicit synthetic instance/clock."""
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import set_config_path
from nanobot.pairing.store import list_pending
from nanobot.webui.settings_system import pairing_payload

args = json.load(sys.stdin)
set_config_path(Path(args["path"]))
with patch("nanobot.pairing.store.time.time", return_value=args["now"]):
    print(json.dumps(pairing_payload(list_pending, now=args["now"])))
