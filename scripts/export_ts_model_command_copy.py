"""Export existing localized model-command receipts for the TS adapter."""
import argparse
import json
from pathlib import Path

from nanobot.command_copy import catalog

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/model-command-copy.json"
encoded = json.dumps({key: values for key, values in sorted(catalog().items()) if key.startswith("model.")}, ensure_ascii=False, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("model command copy is stale")
else:
    path.write_text(encoded)
