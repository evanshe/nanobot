"""Actual pairing state/action/DTO with private explicit path, fixed time and no channels."""
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.config.loader import set_config_path
from nanobot.pairing.store import approve_code, deny_code, list_pending
from nanobot.webui.settings_system import pairing_payload

args = json.load(sys.stdin)
set_config_path(Path(args["path"]))
notices = []
with patch("nanobot.pairing.store.time.time", return_value=args["now"]):
    code = args["code"]
    if args["action"] == "approve":
        result = approve_code(code, on_change=lambda: notices.append(True))
        last = None if result is None else {"ok": True, "action": "approve", "message": f"Approved {result[1]} for {result[0]}", "channel": result[0], "sender_id": result[1], "code": code}
    else:
        result = deny_code(code, on_change=lambda: notices.append(True))
        last = None if not result else {"ok": True, "action": "deny", "message": f"Denied pairing code {code}", "code": code}
    print(json.dumps({"status": 404 if last is None else 200, "payload": None if last is None else pairing_payload(list_pending, last, now=args["now"]), "notices": len(notices)}))
