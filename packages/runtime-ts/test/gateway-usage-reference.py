"""Actual source ledger projection, fixed synthetic time, and private explicit database."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from nanobot.llm_usage.models import LLMCallRecord
from nanobot.llm_usage.store import LLMUsageStore
from nanobot.llm_usage.types import LLMUsage

args = json.load(sys.stdin)
store = LLMUsageStore(Path(args["path"]))
try:
    if args.get("append"):
        store.record(LLMCallRecord(started_at_ms=args["now"], duration_ms=7, provider="synthetic Python writer", model="synthetic-shared-model", source="api", stream=True, finish_reason="stop", usage=LLMUsage.reported(input_tokens=2, output_tokens=3)))
    print(json.dumps(store.usage_payload(view="models" if args["details"] else "overview", timezone_name=args["timezone"], now=datetime.fromtimestamp(args["now"] / 1000, timezone.utc))))
finally:
    store.close()
