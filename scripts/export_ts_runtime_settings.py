"""Export the Python allowlist for the TS gateway runtime settings owner."""
import argparse
import json
from pathlib import Path

from nanobot.webui.settings_runtime import RUNTIME_CONFIG_PATHS

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/runtime-settings.json"
encoded = json.dumps(list(RUNTIME_CONFIG_PATHS), indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("runtime settings allowlist is stale")
else:
    path.write_text(encoded)
