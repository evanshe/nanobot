"""Actual read-only background-style projection on an explicit temporary directory."""
import json
import sys
from pathlib import Path

from nanobot.webui.background import load_background_style

args = json.load(sys.stdin)
print(json.dumps(load_background_style(Path(args["directory"]))))
