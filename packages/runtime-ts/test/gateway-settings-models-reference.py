"""Actual Python model/provider settings metadata; no account or network lookup."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import load_config
from nanobot.webui.settings_models import model_settings_payload

args = json.load(sys.stdin)
with patch.dict(os.environ, {}, clear=True):
    config = load_config(Path(args["path"]))
    result = model_settings_payload(config, oauth_status=lambda _spec: {"configured": False, "account": None, "expires_at": None, "login_supported": False})
# Those operation owners are not implemented by TS; metadata cannot advertise them.
for flag in ("model_api_resolution_supported", "provider_api_configuration_supported", "model_request_overrides_supported"):
    result[flag] = False
print(json.dumps(result))
