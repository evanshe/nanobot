"""Real ordinary service settings reference; synthetic secrets, networking forbidden."""
import json
import os
import sys
from unittest.mock import patch

from nanobot.config.schema import Config
from nanobot.webui.settings_capabilities import (
    capability_settings_payload,
    update_image_generation_settings,
    update_web_search_settings,
)
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError

args = json.load(sys.stdin)
results = []
def status(_spec):
    return {"configured": False, "account": None, "expires_at": None, "login_supported": False}

with patch.dict(os.environ, {}, clear=True), patch("socket.getaddrinfo", side_effect=AssertionError("network forbidden")), patch("socket.socket.connect", side_effect=AssertionError("network forbidden")):
    for case in args["cases"]:
        config = Config.model_validate(case.get("config", args["config"]))
        try:
            query = MutationParams(case["values"])
            if case["service"] == "search":
                changed, _restart = update_web_search_settings(config, query)
            else:
                changed = update_image_generation_settings(config, query, oauth_status=status)
            payload = capability_settings_payload(config, oauth_status=status)
            results.append({"changed": changed, "web": config.tools.web.model_dump(by_alias=True), "image": config.tools.image_generation.model_dump(by_alias=True), "payload": {key: payload[key] for key in ("web_search", "web", "image_generation")}})
        except WebUISettingsError as error:
            results.append({"error": str(error)})
print(json.dumps(results))
