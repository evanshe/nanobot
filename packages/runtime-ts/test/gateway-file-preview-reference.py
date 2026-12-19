"""Real Python preview functions on explicit local synthetic workspace/media paths."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.security.workspace_access import build_workspace_scope
from nanobot.webui.file_preview import (
    WebUIFilePreviewError,
    file_preview_availability_payload,
    file_preview_payload,
    file_reference_payload,
)

args = json.load(sys.stdin)
results = []
with patch.dict(os.environ, {}, clear=True), patch("nanobot.webui.file_preview.get_media_dir", return_value=Path(args["media"])):
    scope = build_workspace_scope(args["workspace"], "restricted")
    for case in args["cases"]:
        metadata, probe = case.get("metadata") == "1", case.get("probe") == "1"
        try:
            handler = file_reference_payload if metadata else file_preview_availability_payload if probe else file_preview_payload
            results.append({"status": 200, "value": handler(case.get("path"), scope=scope)})
        except WebUIFilePreviewError as error:
            if probe and not metadata and error.status in {400, 403, 404, 413, 415}:
                results.append({"status": 200, "value": {"available": False}})
            else:
                results.append({"status": error.status, "value": {"error": error.message}})
print(json.dumps(results))
