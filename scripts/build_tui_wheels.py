"""Bundle verified native TUI releases into platform-specific Python wheels.

Run from the release checkout with ``uv run python -m scripts.build_tui_wheels``.
The universal wheel is an intermediate, not a PyPI upload candidate.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import lzma
import runpy
import stat
import struct
import tarfile
import tempfile
import tomllib
import zipfile
from email.parser import BytesParser
from pathlib import Path, PurePosixPath

# Packaging must use the same archive checks as the installed launcher.
from nanobot.cli.tui_launcher import (
    _verified_release_archive,  # pyright: ignore[reportPrivateUsage]
)
from nanobot.cli.typescript_package import (
    MANAGED_PACKAGES,
    NODE_PAYLOAD,
    PACKAGE_ROOT,
    payload_files,
    runtime_wheel_filename,
    verify_payload,
)
from nanobot.releases import PLATFORMS

ROOT = Path(__file__).resolve().parents[1]


def _digest(data: bytes) -> str:
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()


def source_files(raw: bytes) -> dict[str, bytes]:
    """Compare archive contents without extracting any untrusted path to disk."""
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
        for member in archive:
            if member.isdir():
                continue
            path = PurePosixPath(member.name)
            if (not member.isfile() or path.is_absolute() or ".." in path.parts
                    or member.name in files or not 0 <= member.size <= 20 * 1024 * 1024):
                raise ValueError(f"Invalid TUI source entry: {member.name}")
            stream = archive.extractfile(member)
            assert stream is not None
            files[member.name] = stream.read()
    return files


def _verify_architecture(binary: bytes, target: str) -> None:
    if target.startswith("linux-"):
        machine = 183 if target.endswith("arm64") else 62
        valid = (binary[:6] == b"\x7fELF\x02\x01" and len(binary) >= 20
                 and struct.unpack_from("<H", binary, 18)[0] == machine)
    elif target.startswith("darwin-"):
        cpu = 0x0100000C if target.endswith("arm64") else 0x01000007
        valid = (binary[:4] == b"\xcf\xfa\xed\xfe" and len(binary) >= 8
                 and struct.unpack_from("<I", binary, 4)[0] == cpu)
    else:
        offset = struct.unpack_from("<I", binary, 60)[0] if len(binary) >= 64 else len(binary)
        valid = (binary[:2] == b"MZ" and len(binary) >= offset + 6
                 and binary[offset:offset + 6] == b"PE\x00\x00\x64\x86")
    if not valid:
        raise ValueError(f"TUI executable architecture does not match {target}")


def wheel_files(wheel: Path, version: str, *, platform: str = "any", build: str | None = None) -> tuple[dict[str, bytes], dict[str, int], str]:
    """Verify identity and every RECORD entry for an intermediate or final wheel."""
    prefix = f"nanobot_ai-{version}"
    filename = f"{prefix}{'-' + build if build else ''}-py3-none-{platform}.whl"
    if wheel.name != filename:
        kind = "universal wheel" if platform == "any" else "platform wheel"
        raise ValueError(f"Expected the candidate's {kind} ({version})")
    info_dir = f"{prefix}.dist-info"
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("Duplicate wheel entries")
        for name in names:
            path = PurePosixPath(name)
            if (path.is_absolute() or ".." in path.parts or "\\" in name
                    or (platform == "any" and name.startswith("nanobot/tui/bin/"))
                    or name.endswith(("/RECORD.jws", "/RECORD.p7s"))):
                raise ValueError(f"Unexpected base wheel entry: {name}")
        files = {name: archive.read(name) for name in names if not name.endswith("/")}
        modes = {name: archive.getinfo(name).external_attr >> 16 for name in files}
    metadata = BytesParser().parsebytes(files[f"{info_dir}/METADATA"])
    wheel_metadata = BytesParser().parsebytes(files[f"{info_dir}/WHEEL"])
    if (metadata["Name"] != "nanobot-ai" or metadata["Version"] != version
            or wheel_metadata["Root-Is-Purelib"] != ("true" if platform == "any" else "false")
            or wheel_metadata.get_all("Tag") != [f"py3-none-{platform}"]
            or wheel_metadata["Build"] != build):
        raise ValueError("Base wheel metadata does not match the candidate")
    record = f"{info_dir}/RECORD"
    rows = list(csv.reader(io.StringIO(files[record].decode())))
    if len(rows) != len(files) or {row[0] for row in rows} != set(files):
        raise ValueError("Base wheel RECORD does not cover every file exactly once")
    for name, digest, size in rows:
        expected = ("", "") if name == record else (_digest(files[name]), str(len(files[name])))
        if (digest, size) != expected:
            raise ValueError(f"Base wheel RECORD mismatch: {name}")
    return files, modes, info_dir


def release_bundle(tui_dir: Path, target: str, *, root: Path = ROOT) -> dict[str, bytes]:
    """Validate the archive, architecture and corresponding source once at its owner."""
    asset = f"nanobot-tui-{target}" + (".exe" if target.startswith("win32-") else "")
    archive = tui_dir / f"{asset}.zip"
    raw = archive.read_bytes()
    checksum = archive.with_suffix(".zip.sha256").read_text().split()
    if checksum != [hashlib.sha256(raw).hexdigest(), archive.name]:
        raise ValueError(f"TUI archive checksum mismatch: {archive.name}")
    bundle = _verified_release_archive(raw, asset)
    _verify_architecture(bundle[asset], target)
    notices = bundle["THIRD_PARTY_NOTICES.txt"].decode()
    if f"Target: {target}\n" not in notices:
        raise ValueError("TUI notices do not match the target")
    source_packager = runpy.run_path(str(root / "tui/scripts/package-release.py"))
    source_packager["_validate_opentui_version"](root / "tui", notices)
    expected_source = source_packager["_source_archive"](root / "tui")
    if source_files(bundle["nanobot-tui-source.tar.gz"]) != source_files(expected_source):
        raise ValueError("TUI archive source does not match this release checkout; rebuild it")
    return bundle


def build_wheel(wheel: Path, tui_dir: Path | None, out_dir: Path, target: str, *,
                root: Path = ROOT, runtime_bundle: Path | None = None) -> Path:
    """Combine the verified UI and optional TypeScript runtime into a native wheel."""
    version = tomllib.loads((root / "pyproject.toml").read_text())["project"]["version"]
    platform = MANAGED_PACKAGES[target] if runtime_bundle is not None else PLATFORMS[target]
    tag = f"py3-none-{platform}"
    output = out_dir / (
        runtime_wheel_filename(version, target) if runtime_bundle is not None else f"nanobot_ai-{version}-{tag}.whl"
    )
    if output.exists():
        raise FileExistsError(output)
    asset = f"nanobot-tui-{target}" + (".exe" if target.startswith("win32-") else "")
    if tui_dir is None:
        if runtime_bundle is None:
            raise ValueError("Augmenting a native wheel requires the verified runtime bundle")
        files, modes, info_dir = wheel_files(wheel, version, platform=PLATFORMS[target])
        asset_path = "nanobot/tui/bin/" + asset
        binary = files.pop(asset_path)
        if modes.pop(asset_path) != 0o100755:
            raise ValueError("The accepted base wheel does not have an executable TUI")
        _verify_architecture(binary, target)
        files[asset_path + ".xz"] = lzma.compress(binary)
        modes[asset_path + ".xz"] = 0o100644
    else:
        files, modes, info_dir = wheel_files(wheel, version)
        for name, content in release_bundle(tui_dir, target, root=root).items():
            compress = name == asset and runtime_bundle is not None
            path = f"nanobot/tui/bin/{name}" + (".xz" if compress else "")
            files[path] = lzma.compress(content) if compress else content
            modes[path] = stat.S_IFREG | (0o755 if name == asset and not compress else 0o644)
    if runtime_bundle is not None:
        runtime_files = {name: path.read_bytes() for name, path in payload_files(runtime_bundle).items()}
        verify_payload(runtime_files, version=version, target=target)
        with lzma.LZMAFile(io.BytesIO(runtime_files[NODE_PAYLOAD])) as executable:
            _verify_architecture(executable.read(64 * 1024), target)
        for name, content in runtime_files.items():
            entry = PACKAGE_ROOT + name
            if entry in files:
                raise ValueError("Intermediate wheel already contains a TypeScript runtime")
            files[entry] = content
            modes[entry] = stat.S_IFREG | 0o644
    metadata = BytesParser().parsebytes(files[f"{info_dir}/WHEEL"])
    metadata.replace_header("Root-Is-Purelib", "false")
    metadata.replace_header("Tag", tag)
    if runtime_bundle is not None and target == "win32-x64":
        metadata["Build"] = "1"
    files[f"{info_dir}/WHEEL"] = metadata.as_bytes()
    record = f"{info_dir}/RECORD"
    rows = io.StringIO(newline="")
    writer = csv.writer(rows, lineterminator="\n")
    for name, content in sorted(files.items()):
        if name != record:
            writer.writerow((name, _digest(content), len(content)))
    writer.writerow((record, "", ""))
    files[record] = rows.getvalue().encode()
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tui-wheel-", dir=out_dir) as temporary:
        candidate = Path(temporary) / output.name
        with zipfile.ZipFile(candidate, "w", compression=zipfile.ZIP_DEFLATED,
                             compresslevel=6) as result:
            for name, content in sorted(files.items()):
                entry = zipfile.ZipInfo(name, date_time=(2020, 2, 2, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = (modes.get(name, stat.S_IFREG | 0o644) or 0o100644) << 16
                entry.compress_type = zipfile.ZIP_DEFLATED
                result.writestr(entry, content)
        if candidate.stat().st_size > 100 * 1024 * 1024:
            raise ValueError("Platform wheel exceeds the 100 MiB package index limit")
        # Exclusive creation: a second invocation must not replace an accepted candidate.
        output.hardlink_to(candidate)
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--tui-dir", type=Path, help="Use TUI archives with a universal input wheel")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--target", choices=PLATFORMS)
    parser.add_argument("--runtime-bundle", type=Path, help="Verified native TypeScript payload for --target")
    args = parser.parse_args()
    if args.runtime_bundle is not None and args.target is None:
        parser.error("--runtime-bundle requires --target")
    if args.tui_dir is None and args.runtime_bundle is None:
        parser.error("Supply TUI archives or augment an existing native wheel using --runtime-bundle")
    for target in [args.target] if args.target else PLATFORMS:
        result = build_wheel(
            args.wheel, args.tui_dir, args.out_dir, target,
            runtime_bundle=args.runtime_bundle.resolve(strict=True) if args.runtime_bundle is not None else None,
        )
        print(f"{result} ({result.stat().st_size / 1024 / 1024:.1f} MiB)")


if __name__ == "__main__":
    main()
