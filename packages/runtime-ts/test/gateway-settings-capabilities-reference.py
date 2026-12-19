"""Actual Python capability settings on synthetic config/environment snapshots."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import load_config
from nanobot.webui.settings_capabilities import capability_settings_payload

args = json.load(sys.stdin)
with patch.dict(os.environ, args["environment"], clear=True):
    config = load_config(Path(args["path"]))
    value = capability_settings_payload(config, oauth_status=lambda _spec: {"configured": False, "account": None, "expires_at": None, "login_supported": False})
# TS has no image settings mutation/adapter owner yet; do not advertise that operation.
value["image_generation"]["request_overrides_supported"] = False
print(json.dumps(value))
