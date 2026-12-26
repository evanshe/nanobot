"""Export immutable discovery URLs and release filenames, without contacting a feed."""
import argparse
import json
from pathlib import Path

from nanobot.release_feed import _METADATA_HOSTS, CATALOGUE_URL, PYPI_URL
from nanobot.releases import PLATFORMS, RELEASE_DOWNLOAD

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
value = {"catalogue_url": CATALOGUE_URL, "pypi_url": PYPI_URL, "metadata_hosts": sorted(_METADATA_HOSTS), "platforms": PLATFORMS, "release_download": RELEASE_DOWNLOAD}
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/release-contract.json"
encoded = json.dumps(value, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("release discovery contract is stale")
else:
    path.write_text(encoded)
