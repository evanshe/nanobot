"""Export the current Python local-attachment MIME lookup without opening profiles."""
import argparse
import json
import mimetypes
from pathlib import Path

from nanobot.channels.websocket.attachment_policy import UPLOAD_MIME_ALLOWED
from nanobot.webui.attachments import _MIME_BY_SUFFIX

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true")
args = parser.parse_args()
mimetypes.init()
value = {
    "types": {key: mime for key, mime in sorted(mimetypes.types_map.items()) if mime in UPLOAD_MIME_ALLOWED},
    "overrides": dict(sorted(_MIME_BY_SUFFIX.items())),
    "encodings": sorted(mimetypes.encodings_map),
    "suffixes": dict(sorted(mimetypes.suffix_map.items())),
}
path = Path(__file__).resolve().parents[1] / "packages/runtime-ts/src/gateway/local-attachment-mimes.json"
encoded = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
if args.check:
    if path.read_text() != encoded:
        raise SystemExit("local attachment MIME metadata is stale")
else:
    path.write_text(encoded)
