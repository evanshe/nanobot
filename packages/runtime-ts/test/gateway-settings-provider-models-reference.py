"""Actual advisory catalog owner with synthetic HTTP responses and no account/network access."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

import httpx

from nanobot.webui import settings_api
from nanobot.webui.settings_contracts import WebUISettingsError

args = json.load(sys.stdin)
results = []
for case in args["cases"]:
    calls = []

    def http_get(url, **kwargs):
        calls.append({"url": url, "headers": kwargs["headers"]})
        return httpx.Response(case["status"], json=case["body"], request=httpx.Request("GET", url))

    root = Path(case["path"]).parent
    environment = {**args["environment"], "HOME": str(root), "XDG_DATA_HOME": str(root / "data"), "OAUTH_CLI_KIT_TOKEN_PATH": str(root / "auth" / "missing.json")}
    with patch.dict(os.environ, environment, clear=True), patch.object(settings_api.httpx, "get", side_effect=http_get), patch("httpx.Client.send", side_effect=AssertionError("No online account request is authorized")):
        try:
            value = settings_api.provider_models_payload({"provider": [case["provider"]]}, config_path=Path(case["path"]))
            value.pop("fetched_at")
            results.append({"status": 200, "value": value, "calls": calls})
        except WebUISettingsError as error:
            results.append({"status": error.status, "message": str(error), "calls": calls})
print(json.dumps(results))
