"""Export immutable CLI app brand metadata without installed profiles or network."""
import argparse
import json
from pathlib import Path

from nanobot.apps.cli.service import (
    _BRAND_ALIASES,
    _BRAND_DOMAINS,
    _BRAND_TRAILING_WORDS,
    _BRANDS,
    _CATALOG_SOURCES,
)

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
value = {"brands": _BRANDS, "domains": _BRAND_DOMAINS, "aliases": _BRAND_ALIASES, "trailing_words": _BRAND_TRAILING_WORDS, "catalog_sources": _CATALOG_SOURCES}
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/settings-cli-brands.json"
encoded = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("CLI metadata catalog is stale")
else:
    path.write_text(encoded)
