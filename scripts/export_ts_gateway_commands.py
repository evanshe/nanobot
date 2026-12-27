"""Export Python metadata/copy for commands currently executed by the TS gateway."""
import argparse
import json
from pathlib import Path

from nanobot.command.application import builtin_command_palette
from nanobot.command_copy import catalog

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
root = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway"
supported = {"/compact", "/new", "/stop", "/status", "/model", "/help", "/pairing"}
trigger = {"/trigger"}
dream = {"/dream", "/dream-log", "/dream-restore", "/dream-prompt"}
metadata = [row for row in builtin_command_palette() if row["command"] in supported]
keys = {"help.title", "invalid.args", "invalid.command", *(f"palette.{name.removeprefix('/')}.description" for name in supported | dream | trigger)}
outputs = {"pairing-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key.startswith("pairing.")}, "session-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key in {"new.done", "compact.empty"}}, "status-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key.startswith(("status.", "search."))}, "command-catalog.json": metadata, "dream-command-catalog.json": [row for row in builtin_command_palette() if row["command"] in dream], "dream-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key.startswith("dream.")}, "trigger-command-catalog.json": [row for row in builtin_command_palette() if row["command"] in trigger], "trigger-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key.startswith("trigger.") or key == "palette.trigger.description"}, "help-command-copy.json": {key: value for key, value in sorted(catalog().items()) if key in keys}}
for name, value in outputs.items():
    path = root / name
    encoded = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
    if args.check:
        if path.read_text() != encoded:
            raise SystemExit(f"{name} is stale")
    else:
        path.write_text(encoded)
