"""Actual read-only background-style projection on an explicit temporary directory."""
import json
import sys
from pathlib import Path

from nanobot.webui.background import load_background_style, save_background_style

args = json.load(sys.stdin)
directory = Path(args["directory"])
if args.get("action") == "save":
    try:
        save_background_style(directory, args["payload"].get("blur"), args["payload"].get("veil"))
        print(json.dumps({"status": 200, "value": {"ok": True}, "style": load_background_style(directory)}))
    except ValueError as error:
        print(json.dumps({"status": 400, "message": str(error)}))
else:
    print(json.dumps(load_background_style(directory)))
