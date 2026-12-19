"""Actual Python reminder state on caller-owned temporary storage."""
import json
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.webui.star_prompt import update_star_prompt

args = json.load(sys.stdin)
directory = Path(args["directory"])
directory.mkdir(mode=0o700, parents=True, exist_ok=True)
if args.get("signal_ready"):
    print(json.dumps({"ready": True}), flush=True)
results = []
for step in args["steps"]:
    with patch("nanobot.webui.star_prompt.get_webui_dir", return_value=directory), patch("nanobot.webui.star_prompt.time.time", return_value=step["now"]):
        show = update_star_prompt(step["action"], turn_id=step.get("turn", ""))
    path = directory / "star-prompt.json"
    results.append({"show": show, "state": json.loads(path.read_text()) if path.exists() else None})
print(json.dumps(results), flush=True)
