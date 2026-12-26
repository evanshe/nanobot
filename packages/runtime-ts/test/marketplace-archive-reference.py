"""Construct isolated synthetic ZIPs and run the real source archive validator."""
import base64
import io
import json
import sys
import zipfile
from pathlib import Path

from nanobot.webui.skills_marketplace import SkillsMarketplaceError, _validate_skillhub_archive


class LegacyZipInfo(zipfile.ZipInfo):
    def _encodeFilenameFlags(self):  # noqa: N802 - Override the stdlib ZIP encoding hook.
        return self.filename.encode("cp437"), self.flag_bits


args = json.load(sys.stdin)
root = Path(args["root"])
root.mkdir(parents=True, exist_ok=True)
out = []
for index, case in enumerate(args["cases"]):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for value in case["files"]:
            info = (LegacyZipInfo if value.get("cp437") else zipfile.ZipInfo)(value["path"])
            info.external_attr = value.get("mode", 0o100644) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            if value.get("force_zip64") or value.get("repeat_bytes"):
                with archive.open(info, "w", force_zip64=True) as output:
                    count = value.get("repeat_bytes", 0)
                    while count:
                        size = min(count, 1024 * 1024)
                        output.write(b"0" * size)
                        count -= size
                    if not value.get("repeat_bytes"):
                        output.write(value.get("content", "").encode())
            else:
                archive.writestr(info, value.get("content", ""))
    data = stream.getvalue()
    path = root / f"{index}.zip"
    path.write_bytes(data)
    try:
        receipt = {"status": 200, "fingerprint": _validate_skillhub_archive(path)}
    except SkillsMarketplaceError as error:
        receipt = {"status": error.status, "error": error.message}
    out.append({"archive": base64.b64encode(data).decode(), "receipt": receipt})
print(json.dumps(out))
