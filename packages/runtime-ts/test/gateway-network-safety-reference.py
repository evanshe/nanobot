"""Pure source network configuration mutation; no files, environment or network access."""
import json
import sys

from nanobot.config.schema import Config
from nanobot.webui.settings_capabilities import update_network_safety_settings
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError

results = []
for values in json.load(sys.stdin):
    config = Config()
    try:
        changed, mode = update_network_safety_settings(config, MutationParams(values))
        results.append({"changed": changed, "mode": mode, "local": config.tools.webui_allow_local_service_access})
    except WebUISettingsError as error:
        results.append({"error": str(error)})
print(json.dumps(results))
