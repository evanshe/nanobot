"""Prepare the separately approved TypeScript extension of an existing release candidate."""

from __future__ import annotations

import argparse
import hashlib
import io
import lzma
from pathlib import Path

from nanobot.cli.typescript_package import MANAGED_PACKAGES, PACKAGE_ROOT, verify_payload
from nanobot.releases import (
    PLATFORMS,
    RUNTIME_RELEASE_MANIFEST,
    ReleaseArtifact,
    ReleaseManifest,
    RuntimeReleaseManifest,
)
from scripts.build_tui_wheels import ROOT, build_wheel, wheel_files


def artifact_record(path: Path) -> ReleaseArtifact:
    with path.open("rb") as stream:
        return ReleaseArtifact(filename=path.name, size=path.stat().st_size, sha256=hashlib.file_digest(stream, "sha256").hexdigest())


def verify_runtime_wheel(
    base: Path, runtime: Path, *, version: str, target: str, candidate_commit: str, root: Path = ROOT,
) -> None:
    """The extension can add its runtime and compress the original TUI bytes."""
    original, raw_modes, _ = wheel_files(base, version, platform=PLATFORMS[target])
    files, modes, info = wheel_files(
        runtime, version, platform=MANAGED_PACKAGES[target], build="1" if target == "win32-x64" else None,
    )
    embedded = {name.removeprefix(PACKAGE_ROOT): content for name, content in files.items() if name.startswith(PACKAGE_ROOT)}
    verify_payload(embedded, version=version, target=target)
    if original.get("nanobot/_build_commit.txt", b"").decode().strip() != candidate_commit:
        raise ValueError("The wheel build commit differs from the reviewed release")
    source_paths = (
        "packages/runtime-ts/src/", "packages/runtime-ts/resources/", "packages/client-events/",
    )
    tracked = {path.relative_to(root).as_posix(): path.read_bytes()
               for prefix in source_paths for path in (root / prefix).rglob("*")
               if path.is_file() and "node_modules" not in path.relative_to(root).parts}
    for relative in ("packages/runtime-ts/package.json", "packages/runtime-ts/package-lock.json"):
        tracked[relative] = (root / relative).read_bytes()
    packaged = {name: content for name, content in embedded.items()
                if name.startswith(source_paths) or name in tracked}
    if packaged != tracked:
        raise ValueError("The TypeScript bundle source differs from the reviewed candidate checkout")
    if any(modes[PACKAGE_ROOT + name] != 0o100644 for name in embedded):
        raise ValueError("The wheel runtime must use regular, non-executable payload files")
    asset = f"nanobot/tui/bin/nanobot-tui-{target}" + (".exe" if target == "win32-x64" else "")
    compressed = asset + ".xz"
    if compressed not in files or modes[compressed] != 0o100644 or raw_modes[asset] != 0o100755:
        raise ValueError("The platform wheel has an unsupported TUI payload")
    with lzma.LZMAFile(io.BytesIO(files[compressed]), "rb") as executable:
        if executable.read(len(original[asset]) + 1) != original[asset]:
            raise ValueError("The compressed TUI must match the exact base wheel executable")
    ignored = {f"{info}/WHEEL", f"{info}/RECORD", asset, compressed}
    other = {name: content for name, content in files.items() if name not in ignored and not name.startswith(PACKAGE_ROOT)}
    if other != {name: content for name, content in original.items() if name not in ignored}:
        raise ValueError("The runtime wheel changes additional bytes from the base wheel")


def assemble(base: Path, output: Path, *, wheel: Path, bundles: Path, root: Path = ROOT) -> RuntimeReleaseManifest:
    """Write the companion manifest only after checking the entire extension set."""
    payload = (base / "release-manifest.json").read_bytes()
    manifest = ReleaseManifest.model_validate_json(payload)
    for record in manifest.artifacts:
        path = base / record.filename
        if not path.is_file() or path.is_symlink() or artifact_record(path) != record:
            raise ValueError(f"The original release manifest does not match {record.filename}")
    output.mkdir(parents=True, exist_ok=False)
    records = []
    for target in MANAGED_PACKAGES:
        native = build_wheel(wheel, base, output, target, root=root, runtime_bundle=(bundles / target).resolve(strict=True))
        original = base / f"nanobot_ai-{manifest.version}-py3-none-{PLATFORMS[target]}.whl"
        verify_runtime_wheel(original, native, version=manifest.version, target=target,
                             candidate_commit=manifest.candidate_commit, root=root)
        records.append(artifact_record(native))
    extension = RuntimeReleaseManifest(
        version=manifest.version, candidate_commit=manifest.candidate_commit,
        base_manifest_sha256=hashlib.sha256(payload).hexdigest(), artifacts=records,
    )
    with (output / RUNTIME_RELEASE_MANIFEST).open("x", encoding="utf-8") as stream:
        stream.write(extension.model_dump_json(indent=2) + "\n")
    return extension


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True, help="Original, immutable 16-artifact candidate")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, required=True, help="Original universal build input")
    parser.add_argument("--bundles", type=Path, required=True, help="Five native bundles named by target")
    args = parser.parse_args()
    print(assemble(args.base, args.output, wheel=args.wheel, bundles=args.bundles).model_dump_json())


if __name__ == "__main__":
    main()
