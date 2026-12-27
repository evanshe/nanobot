"""Prepare the separately approved TypeScript extension of an existing release candidate."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import lzma
import shutil
from pathlib import Path

from nanobot.cli.typescript_package import (
    MANAGED_PACKAGES,
    NODE_VERSION,
    PACKAGE_ROOT,
    runtime_wheel_filename,
    verify_payload,
)
from nanobot.releases import (
    PLATFORMS,
    RUNTIME_RELEASE_MANIFEST,
    ReleaseArtifact,
    ReleaseManifest,
    RuntimeReleaseManifest,
)
from scripts.build_tui_wheels import ROOT, wheel_files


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


_NATIVE_HOSTS = {
    "linux-arm64": ("linux", {"aarch64", "arm64"}),
    "linux-x64": ("linux", {"x86_64"}),
    "darwin-arm64": ("darwin", {"arm64"}),
    "darwin-x64": ("darwin", {"x86_64"}),
    "win32-x64": ("windows", {"amd64", "x86_64"}),
}


def _report(path: Path) -> dict:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 256 * 1024:
        raise ValueError(f"Expected a bounded native test report: {path.name}")
    raw = json.loads(path.read_bytes())
    if not isinstance(raw, dict):
        raise ValueError(f"Invalid native test report: {path.name}")
    return raw


def accepted_artifact(directory: Path, *, version: str, target: str, candidate_commit: str) -> ReleaseArtifact:
    """Bind native build, startup and updater evidence to one exact wheel."""
    wheel = directory / runtime_wheel_filename(version, target)
    if wheel.is_symlink() or not wheel.is_file():
        raise ValueError(f"Native acceptance is missing its exact {target} wheel")
    artifact = artifact_record(wheel)
    abi = _report(directory / "native-abi.json")
    install = _report(directory / "native-install.json")
    lifecycle = _report(directory / "native-typescript.json")
    update = _report(directory / "packaged-update-report.json")
    system, machines = _NATIVE_HOSTS[target]
    entries = abi.get("native")
    if ((abi.get("target"), abi.get("node_version"), abi.get("version")) != (target, NODE_VERSION, version)
            or not isinstance(entries, dict) or not {"node.exe" if system == "windows" else "node",
                "packages/runtime-ts/native/build/Release/session_fs.node",
                "packages/runtime-ts/node_modules/sqlite3/build/Release/node_sqlite3.node"} <= set(entries)):
        raise ValueError(f"Native ABI report does not identify {target}")
    if (install.get("version") != version or install.get("candidate_commit") != candidate_commit
            or str(install.get("platform")).lower() != system or str(install.get("machine")).lower() not in machines
            or install.get("frontend_build_tools_on_path") is not False
            or install.get("native_protocol_probe") != "1"
            or not all(install.get(key) is True for key in ("gateway_ready", "gateway_process_stopped", "installer_launcher_version_verified"))):
        raise ValueError(f"Clean installation did not pass for {target}")
    service = {"linux": "systemd", "darwin": "launchd", "windows": None}[system]
    if (lifecycle.get("wheel") != artifact.filename or lifecycle.get("wheel_sha256") != artifact.sha256
            or lifecycle.get("service_command") != service or lifecycle.get("frontend_tools_on_path") is not False
            or system == "windows" and lifecycle.get("windows_acl_verified") is not True
            or not all(lifecycle.get(key) is True for key in (
                "cooperative_stop", "protected_restart", "copied_legacy_wal_attachment", "supervisor_exit_recovery",
                "parked_http_admission_refused", "busy_update_refused", "private_local_resource_verified",
            )) or type(lifecycle.get("served_module_entrypoints")) is not int or lifecycle["served_module_entrypoints"] < 1):
        raise ValueError(f"Packaged TypeScript lifecycle did not pass on the exact {target} wheel")
    scenarios = update.get("scenarios")
    if (update.get("target_sha256") != artifact.sha256 or update.get("candidate_commit") != candidate_commit
            or update.get("version") != version or str(update.get("platform")).lower() != system
            or str(update.get("machine")).lower() not in machines or update.get("journey_count") != 3
            or not isinstance(scenarios, list) or len(scenarios) != 2
            or any(not isinstance(item, dict) for item in scenarios)
            or [item.get("scenario") for item in scenarios] != ["upgrade", "restart-failure"]):
        raise ValueError(f"Packaged update evidence does not match the exact {target} wheel")
    upgraded, restored = scenarios
    retry = restored.get("subsequent_update")
    if (not isinstance(retry, dict) or restored.get("phase") != "restored"
            or restored.get("typescript_startup_failure_observed") is not True
            or not all(item.get("authenticated_history_preserved") is True and item.get("sqlite_records_preserved") is True
                       and item.get("continued_write_and_second_start") is True for item in (upgraded, restored, retry))
            or not all(item.get("phase") == "succeeded" and item.get("target_sha256") == artifact.sha256
                       and item.get("target_unmodified") is True for item in (upgraded, retry))):
        raise ValueError(f"Packaged update and recovery did not pass for {target}")
    return artifact


def assemble(base: Path, output: Path, *, accepted: Path, root: Path = ROOT) -> RuntimeReleaseManifest:
    """Copy the exact accepted wheels after checking the immutable base and evidence."""
    payload = (base / "release-manifest.json").read_bytes()
    manifest = ReleaseManifest.model_validate_json(payload)
    for record in manifest.artifacts:
        path = base / record.filename
        if not path.is_file() or path.is_symlink() or artifact_record(path) != record:
            raise ValueError(f"The original release manifest does not match {record.filename}")
    records = []
    for target in MANAGED_PACKAGES:
        directory = accepted / target
        record = accepted_artifact(directory, version=manifest.version, target=target, candidate_commit=manifest.candidate_commit)
        original = base / f"nanobot_ai-{manifest.version}-py3-none-{PLATFORMS[target]}.whl"
        verify_runtime_wheel(original, directory / record.filename, version=manifest.version, target=target,
                             candidate_commit=manifest.candidate_commit, root=root)
        records.append((directory, record))
    output.mkdir(parents=True, exist_ok=False)
    for directory, record in records:
        with (directory / record.filename).open("rb") as source, (output / record.filename).open("xb") as target_archive:
            shutil.copyfileobj(source, target_archive)
        if artifact_record(output / record.filename) != record:
            raise ValueError(f"Native acceptance wheel changed during assembly: {record.filename}")
    extension = RuntimeReleaseManifest(
        version=manifest.version, candidate_commit=manifest.candidate_commit,
        base_manifest_sha256=hashlib.sha256(payload).hexdigest(), artifacts=[record for _, record in records],
    )
    with (output / RUNTIME_RELEASE_MANIFEST).open("x", encoding="utf-8") as stream:
        stream.write(extension.model_dump_json(indent=2) + "\n")
    return extension


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True, help="Original, immutable 16-artifact candidate")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--accepted", type=Path, required=True, help="Five accepted native wheel and report directories named by target")
    args = parser.parse_args()
    print(assemble(args.base, args.output, accepted=args.accepted).model_dump_json())


if __name__ == "__main__":
    main()
