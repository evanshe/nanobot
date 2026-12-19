"""Complete Python settings response on explicit isolated synthetic data only."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.webui import settings_api

args = json.load(sys.stdin)
with patch.dict(os.environ, {}, clear=True), patch("nanobot.webui.settings_system.COMMIT", args["commit"]), patch("nanobot.webui.settings_system.sandbox_settings_status", return_value=None), patch("nanobot.webui.settings_capabilities.read_webui_default_access_mode", return_value="default"), patch.object(settings_api, "__version__", args["version"]), patch.object(settings_api, "_oauth_provider_status", return_value={"configured": False, "account": None, "expires_at": None, "login_supported": False}):
    result = settings_api.settings_payload(config_path=Path(args["path"]), restart_required_sections=args["sections"], runtime_capability_overrides={"can_restart_engine": False, "can_open_logs": False, "can_export_diagnostics": False})
result.pop("environment")
result["advanced"].pop("exec_sandbox_status")
for flag in ("model_api_resolution_supported", "provider_api_configuration_supported", "model_request_overrides_supported"):
    result[flag] = False
result["image_generation"]["request_overrides_supported"] = False
print(json.dumps(result))
