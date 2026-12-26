"""Export immutable marketplace endpoints and archive limits without network or installation."""
import argparse
import json
from pathlib import Path

from nanobot.webui import skills_marketplace as source

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
value = {name.lower(): getattr(source, "_" + name) for name in ["SEARCH_URL", "TRENDING_URL", "SKILL_PAGE_BASE_URL", "SKILLHUB_API_BASE_URL", "SKILLHUB_SEARCH_URL", "SKILLHUB_TRENDING_URL", "SKILLHUB_DOWNLOAD_URL", "SKILLHUB_PAGE_BASE_URL", "ALL_TIME_URLS", "SKILLHUB_MAX_DOWNLOAD_BYTES", "SKILLHUB_MAX_UNPACKED_BYTES", "SKILLHUB_MAX_FILES", "WEEKLY_CACHE_TTL_SECONDS"]}
value["cp437"] = bytes(range(256)).decode("cp437")
value.update({"source_pattern": source._SOURCE_RE.pattern, "skill_pattern": source._SKILL_RE.pattern, "version_pattern": source._VERSION_RE.pattern})
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/skills-marketplace-contract.json"
encoded = json.dumps(value, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("skills marketplace contract is stale")
else:
    path.write_text(encoded)
