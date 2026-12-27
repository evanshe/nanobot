"""Locate and verify the TypeScript payload shipped in a native wheel."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import platform
import stat
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import cast

import nanobot

NODE_VERSION = "24.22.3"
# Published Node.js v24.22.3 distribution archive identities. They pin the
# official executable and its notices together before the archive is opened.
NODE_ARCHIVES = {
    "darwin-arm64": (".tar.gz", "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"),
    "darwin-x64": (".tar.gz", "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"),
    "linux-arm64": (".tar.xz", "6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c"),
    "linux-x64": (".tar.xz", "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb"),
    "win32-x64": (".zip", "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f"),
}
PACKAGE_ROOT = "nanobot/ts_runtime/"
MANIFEST = "manifest.json"
MAX_MANIFEST_BYTES = 8 * 1024 * 1024
NODE_PAYLOAD = "node.xz"
MAX_NODE_BYTES = 160 * 1024 * 1024
MANAGED_PACKAGES = {
    "linux-arm64": "manylinux_2_28_aarch64",
    "linux-x64": "manylinux_2_28_x86_64",
    "darwin-arm64": "macosx_14_0_arm64",
    "darwin-x64": "macosx_14_0_x86_64",
    "win32-x64": "win_amd64",
}


def runtime_wheel_filename(version: str, target: str) -> str:
    # Windows uses the same ABI as the existing wheel, so give the optional
    # runtime variant its own build tag and retain the original release name.
    build = "-1" if target == "win32-x64" else ""
    return f"nanobot_ai-{version}{build}-py3-none-{MANAGED_PACKAGES[target]}.whl"


def archive_name(target: str) -> str:
    suffix, _ = NODE_ARCHIVES[target]
    archive_target = target.replace("win32-", "win-", 1) if target.startswith("win32-") else target
    return f"node-v{NODE_VERSION}-{archive_target}{suffix}"


def node_filename(target: str) -> str:
    return "node.exe" if target.startswith("win32-") else "node"


def native_target() -> str:
    machine = platform.machine().lower()
    architecture = {"aarch64": "arm64", "arm64": "arm64", "amd64": "x64", "x86_64": "x64"}.get(machine)
    operating_system = "linux" if sys.platform.startswith("linux") else sys.platform
    target = f"{operating_system}-{architecture}"
    if target not in MANAGED_PACKAGES:
        raise ValueError("This platform has no packaged TypeScript runtime")
    return target


def sha256_file(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _valid_digest(value: object) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(character in "0123456789abcdef" for character in value)


@dataclass(frozen=True)
class PackageInventory:
    files: dict[str, str]
    node_digest: str
    node_size: int


def file_inventory(raw: bytes, *, version: str, target: str) -> PackageInventory:
    if len(raw) > MAX_MANIFEST_BYTES:
        raise ValueError("The TypeScript package manifest exceeds its size limit")
    data: object = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Invalid TypeScript package manifest")
    identity = cast(dict[str, object], data)
    if (
        identity.get("schema_version") != 1
        or identity.get("version") != version
        or identity.get("target") != target
        or identity.get("node_version") != NODE_VERSION
        or identity.get("node_archive_sha256") != NODE_ARCHIVES[target][1]
    ):
        raise ValueError("TypeScript package version, platform or archive identity mismatch")
    node_digest, node_size = identity.get("node_sha256"), identity.get("node_size")
    if not isinstance(node_digest, str) or not _valid_digest(node_digest) or type(node_size) is not int or not 1 <= node_size <= MAX_NODE_BYTES:
        raise ValueError("Invalid TypeScript package executable identity")
    records = identity.get("files")
    if not isinstance(records, dict):
        raise ValueError("Invalid TypeScript package file inventory")
    entries = cast(dict[object, object], records)
    if not 1 <= len(entries) <= 30_000:
        raise ValueError("Invalid TypeScript package file inventory")
    inventory: dict[str, str] = {}
    folded: set[str] = set()
    for name, sha in entries.items():
        if not isinstance(name, str) or len(name) > 512 or not isinstance(sha, str):
            raise ValueError("Invalid TypeScript package file record")
        relative = PurePosixPath(name)
        if (
            name != relative.as_posix() or name in {".", MANIFEST} or relative.is_absolute()
            or ".." in relative.parts or any(character in name for character in "\\:\0")
            or name.casefold() in folded or not _valid_digest(sha)
        ):
            raise ValueError("Invalid TypeScript package file identity")
        inventory[name] = sha
        folded.add(name.casefold())
    required = {
        NODE_PAYLOAD,
        "NODE-LICENSE.txt",
        "packages/runtime-ts/package.json",
        "packages/runtime-ts/package-lock.json",
        "packages/runtime-ts/src/gateway/pilot.ts",
        "packages/runtime-ts/src/gateway/pilot-trigger.ts",
        "packages/runtime-ts/resources/templates/agent/dream.md",
        "packages/runtime-ts/native/build/Release/session_fs.node",
        "packages/runtime-ts/node_modules/sqlite3/build/Release/node_sqlite3.node",
        "packages/runtime-ts/node_modules/sharp/package.json",
        "packages/client-events/message-capabilities.mts",
    }
    if not required <= inventory.keys():
        raise ValueError("The TypeScript package is missing required runtime files")
    return PackageInventory(inventory, node_digest, node_size)


def verify_payload(files: Mapping[str, bytes], *, version: str, target: str) -> None:
    """Verify an extracted native bundle before adding it to a release wheel."""
    if MANIFEST not in files:
        raise ValueError("The TypeScript package manifest is missing")
    expected = file_inventory(files[MANIFEST], version=version, target=target).files
    if set(files) != {MANIFEST, *expected} or any(
        hashlib.sha256(files[name]).hexdigest() != digest for name, digest in expected.items()
    ):
        raise ValueError("The TypeScript package payload failed its integrity check")


def payload_files(root: Path, *, allow_package_manager_links: bool = False) -> dict[str, Path]:
    """Return exact regular payload files and reject symbolic aliases."""
    if root.resolve() != root or not root.is_dir():
        raise ValueError("TypeScript package root must be a canonical directory")
    result: dict[str, Path] = {}
    for entry in root.rglob("*"):
        info = entry.lstat()
        if stat.S_ISDIR(info.st_mode) and entry.resolve() == entry:
            continue
        if (
            not stat.S_ISREG(info.st_mode) or entry.resolve() != entry
            or info.st_nlink != 1 and not allow_package_manager_links
        ):
            raise ValueError("The TypeScript package contains a link or unsupported file")
        result[entry.relative_to(root).as_posix()] = entry
    return result


@dataclass(frozen=True)
class TypeScriptPackage:
    root: Path
    target: str
    inventory: PackageInventory

    def materialize_node(self, cache: Path) -> Path:
        """Expand the verified executable atomically in an owner-private cache."""
        from nanobot.utils.packaged_executable import materialize_packaged_executable

        return materialize_packaged_executable(
            self.root / NODE_PAYLOAD, cache, name=node_filename(self.target),
            digest=self.inventory.node_digest, max_size=self.inventory.node_size,
            expected_size=self.inventory.node_size,
        )

    @property
    def runtime(self) -> Path:
        return self.root / "packages/runtime-ts"

    @classmethod
    def installed(cls) -> TypeScriptPackage:
        root = Path(nanobot.__file__).resolve().parent / "ts_runtime"
        if not root.exists():
            raise ValueError("Install a native nanobot wheel with the bundled TypeScript runtime")
        target = native_target()
        # Managers such as uv can hardlink trusted wheel bytes into a venv.
        # The inventory still requires the exact installed bytes at every path.
        actual = payload_files(root, allow_package_manager_links=True)
        manifest = actual.get(MANIFEST)
        if manifest is None or manifest.stat().st_size > MAX_MANIFEST_BYTES:
            raise ValueError("The TypeScript package manifest is missing or oversized")
        inventory = file_inventory(manifest.read_bytes(), version=nanobot.__version__, target=target)
        required = {MANIFEST, *inventory.files}
        # pip may compile bundled Python skill sources at installation time.
        # Those interpreter caches are derived files outside the wheel inventory.
        bytecode = {
            Path(importlib.util.cache_from_source(str(root / name), optimization=optimization))
            .relative_to(root).as_posix()
            for name in inventory.files if name.endswith(".py")
            for optimization in ("", "1", "2")
        }
        if not required <= actual.keys() <= required | bytecode or any(
            sha256_file(actual[name]) != digest for name, digest in inventory.files.items()
        ):
            raise ValueError("The installed TypeScript package failed its integrity check")
        return cls(root, target, inventory)
