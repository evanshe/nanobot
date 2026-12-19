"""Run actual model API preview against explicit synthetic config files, with no clients."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.webui import settings_api
from nanobot.webui.settings_contracts import WebUISettingsError

args = json.load(sys.stdin)
results = []
with patch.dict(os.environ, args["environment"], clear=True):
    for case in args["cases"]:
        try:
            value = settings_api.model_api_resolution_payload({key: [value] for key, value in case["query"].items()}, config_path=Path(case["path"]))
            results.append({"status": 200, "value": value})
        except WebUISettingsError as error:
            results.append({"status": error.status, "message": str(error)})
print(json.dumps(results))
