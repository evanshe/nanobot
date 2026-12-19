"""Export Python directory-browser case folding for the TS gateway boundary."""
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/casefold.json"
value = {chr(code): chr(code).casefold() for code in range(0x110000) if chr(code).casefold() != chr(code)}
encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("gateway case-fold table is stale")
else:
    path.write_text(encoded)
