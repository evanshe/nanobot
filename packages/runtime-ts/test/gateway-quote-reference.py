"""Pure actual Python quote owner; no user configuration or services."""
import json
import sys
from dataclasses import asdict

from nanobot.runtime_context import normalize_webui_quote, webui_quote_runtime_context

values = json.load(sys.stdin)
results = []
for value in values:
    block = webui_quote_runtime_context({"_webui_quote": value})
    results.append({"quote": normalize_webui_quote(value), "block": asdict(block) if block else None})
json.dump(results, sys.stdout, ensure_ascii=False)
