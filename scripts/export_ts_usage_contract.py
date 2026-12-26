"""Export the source ledger schema and stable aggregation fields without retaining data."""
import argparse
import json
import sqlite3
import tempfile
from pathlib import Path

from nanobot.llm_usage.store import (
    _ERROR_KINDS,
    _FINISH_REASONS,
    _REQUEST_COLUMNS,
    _USAGE_COLUMNS,
    LLMUsageStore,
    _clean_error_kind,
    _clean_finish_reason,
)

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
with tempfile.TemporaryDirectory(prefix="nanobot-usage-contract-") as directory:
    path = Path(directory) / "usage.sqlite3"
    store = LLMUsageStore(path)
    store.count()
    store.close()
    with sqlite3.connect(path) as connection:
        schema = [row[0] for row in connection.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type DESC,name")]
value = {"schema": schema, "usage_fields": list(_USAGE_COLUMNS), "request_fields": list(_REQUEST_COLUMNS), "error_kinds": sorted(_ERROR_KINDS), "finish_reasons": sorted(_FINISH_REASONS), "unknown_finish_reason": _clean_finish_reason("SYNTH_UNKNOWN"), "unknown_error_kind": _clean_error_kind("SYNTH_UNKNOWN")}
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/usage-contract.json"
encoded = json.dumps(value, indent=2, ensure_ascii=False) + "\n"
if args.check:
    assert path.read_text() == encoded, "usage metadata is stale"
else:
    path.write_text(encoded)
