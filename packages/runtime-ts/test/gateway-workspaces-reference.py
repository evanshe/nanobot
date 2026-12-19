"""Compare only synthetic project browser inputs using the Python boundary."""
import json
import sys
from pathlib import Path

from nanobot.webui.workspace_browser import browse_workspace_directories

args = json.load(sys.stdin)
print(json.dumps(browse_workspace_directories(
    args.get("path", ""), default_workspace=Path(args["workspace"]),
    query=args.get("q", ""), show_hidden=args.get("hidden", False),
    allow_partial=args.get("partial", False),
)))
