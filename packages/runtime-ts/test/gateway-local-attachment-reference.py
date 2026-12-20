"""Read-only Python attachment inspection on synthetic roots, with networking forbidden."""
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.channels.websocket.attachment_policy import AttachmentIngressLimits
from nanobot.security.workspace_access import build_workspace_scope
from nanobot.webui.attachments import inspect_local_attachment
from nanobot.webui.file_preview import WebUIFilePreviewError

args = json.load(sys.stdin)
results = []
with patch.dict(os.environ, {"HOME": args["home"]}, clear=True), patch("nanobot.webui.file_preview.get_media_dir", return_value=Path(args["media"])), patch("socket.getaddrinfo", side_effect=AssertionError("network forbidden")), patch("socket.socket.connect", side_effect=AssertionError("network forbidden")):
    scope = build_workspace_scope(args["workspace"], "restricted")
    for path in args["paths"]:
        try:
            results.append({"status": 200, "value": inspect_local_attachment(path, scope=scope, limits=AttachmentIngressLimits())})
        except WebUIFilePreviewError as error:
            results.append({"status": error.status, "value": {"error": error.message}})
print(json.dumps(results))
