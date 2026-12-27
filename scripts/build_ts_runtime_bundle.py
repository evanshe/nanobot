"""Build a verified TypeScript payload on the target's native ABI baseline."""

from __future__ import annotations

import argparse
import json
import lzma
import os
import re
import shutil
import struct
import subprocess
import tarfile
import tempfile
import tomllib
import zipfile
from pathlib import Path

from nanobot.cli.typescript_package import (
    MANIFEST,
    NODE_ARCHIVES,
    NODE_PAYLOAD,
    NODE_VERSION,
    archive_name,
    file_inventory,
    native_target,
    node_filename,
    payload_files,
    sha256_file,
)

ROOT = Path(__file__).resolve().parents[1]
_WINDOWS_HEADERS_SHA256 = "bc93bde109befc916a62348caae708a48f9550150d786398fea2d773607c18da"
_WINDOWS_LIBRARY_SHA256 = "a0a84aa03917b578d286010b7521837e9ff1136ffb2e4a406c14316c33fd06f7"
_LINUX_VERSIONS = {"GLIBC": (2, 28), "GLIBCXX": (3, 4, 25), "CXXABI": (1, 3, 11)}
_LINUX_SYSTEM_LIBRARIES = frozenset({
    "libc.so.6", "libdl.so.2", "libgcc_s.so.1", "libm.so.6", "libpthread.so.0", "libresolv.so.2",
    "librt.so.1", "libstdc++.so.6", "libutil.so.1", "ld-linux-x86-64.so.2", "ld-linux-aarch64.so.1",
})


def extract_node(archive: Path, directory: Path, target: str) -> Path:
    if archive.name != archive_name(target) or sha256_file(archive) != NODE_ARCHIVES[target][1]:
        raise ValueError("The Node.js archive does not match the pinned release")
    if target.startswith("win32-"):
        with zipfile.ZipFile(archive) as source:
            source.extractall(directory)
        return directory / archive.name.removesuffix(".zip")
    with tarfile.open(archive) as source:
        source.extractall(directory, filter="data")
    return directory / archive.name.removesuffix(".tar.gz").removesuffix(".tar.xz")


def node_headers(
    distribution: Path, work: Path, *, windows: bool, headers: Path | None, import_library: Path | None,
) -> Path:
    if not windows:
        if not (distribution / "include/node/node.h").is_file():
            raise ValueError("The verified Node.js distribution has no native headers")
        return distribution
    if (
        headers is None or import_library is None
        or sha256_file(headers) != _WINDOWS_HEADERS_SHA256
        or sha256_file(import_library) != _WINDOWS_LIBRARY_SHA256
    ):
        raise ValueError("Supply Node.js headers and the x64 import library matching the pinned Windows release")
    with tarfile.open(headers) as source:
        source.extractall(work, filter="data")
    root = work / f"node-v{NODE_VERSION}"
    (root / "Release").mkdir()
    shutil.copyfile(import_library, root / "Release/node.lib")
    return root


def _macos_minimum(path: Path) -> tuple[int, int, int]:
    """Read the deployment target of a native 64-bit Mach-O executable."""
    with path.open("rb") as stream:
        header = stream.read(32)
        if header[:4] != b"\xcf\xfa\xed\xfe":
            raise ValueError(f"Expected a native Mach-O executable: {path.name}")
        count, length = struct.unpack_from("<II", header, 16)
        if count > 1024 or length > 1024 * 1024:
            raise ValueError(f"Invalid Mach-O load commands: {path.name}")
        commands = stream.read(length)
    offset = 0
    for _ in range(count):
        command, size = struct.unpack_from("<II", commands, offset)
        if size < 8 or offset + size > len(commands):
            raise ValueError(f"Invalid Mach-O load command: {path.name}")
        if command in {0x24, 0x32}:
            version = struct.unpack_from("<I", commands, offset + (12 if command == 0x32 else 8))[0]
            return version >> 16, version >> 8 & 255, version & 255
        offset += size
    raise ValueError(f"Mach-O deployment target is missing: {path.name}")


def native_report(root: Path, target: str) -> dict[str, object]:
    files = payload_files(root)
    binaries = {
        key: path for key, path in files.items()
        if key == node_filename(target) or path.suffix in {".node", ".dylib", ".dll"}
        or ".so." in path.name or path.suffix == ".so"
    }
    report: dict[str, object] = {}
    if target.startswith("linux-"):
        readelf = shutil.which("readelf")
        if readelf is None:
            raise ValueError("readelf is required to verify the Linux runtime ABI")
        bundled_libraries = {path.name for path in binaries.values() if ".so" in path.name}
        for relative, path in binaries.items():
            record = subprocess.check_output([readelf, "--wide", "--version-info", "--dynamic", path], text=True)
            needed = sorted(set(re.findall(r"Shared library: \[([^]]+)]", record)))
            if set(needed) - (_LINUX_SYSTEM_LIBRARIES | bundled_libraries):
                raise ValueError(f"{relative} needs nonportable native libraries: {', '.join(needed)}")
            versions: dict[str, tuple[int, ...]] = {}
            for family, number in re.findall(r"\b(GLIBCXX|GLIBC|CXXABI)_([\d.]+)\b", record):
                versions[family] = max(versions.get(family, ()), tuple(map(int, number.split("."))))
            for family, version in versions.items():
                if version > _LINUX_VERSIONS[family]:
                    raise ValueError(f"{relative} requires {family} {version}, above the Linux wheel baseline")
            if "GLIBC_PRIVATE" in record:
                raise ValueError(f"{relative} imports private glibc symbols")
            report[relative] = {"versions": versions, "libraries": needed}
    elif target.startswith("darwin-"):
        for relative, path in binaries.items():
            minimum = _macos_minimum(path)
            if minimum > (14, 0, 0):
                raise ValueError(f"{relative} requires macOS {minimum}, above the wheel baseline")
            report[relative] = {"minimum_macos": minimum}
    else:
        for relative, path in binaries.items():
            with path.open("rb") as stream:
                header = stream.read(64)
                if header[:2] != b"MZ":
                    raise ValueError(f"Expected a native PE executable: {path.name}")
                stream.seek(struct.unpack_from("<I", header, 60)[0])
                if stream.read(6) != b"PE\x00\x00\x64\x86":
                    raise ValueError(f"Expected an x64 PE executable: {path.name}")
            report[relative] = {"architecture": "x64"}
    return report


def compact_production_modules(runtime: Path, target: str) -> None:
    modules = runtime / "node_modules"
    for mapping in modules.rglob("*.map"):
        mapping.unlink()
    # SQLite declares node-gyp as an optional build dependency. Native loading
    # uses its compiled module and does not need the compiler package.
    shutil.rmtree(modules / "node-gyp", ignore_errors=True)
    # SQLite loads the compiled N-API module. Its amalgamation and C++ sources
    # are inputs to the isolated build above.
    sqlite = modules / "sqlite3"
    for name in ("deps", "src"):
        shutil.rmtree(sqlite / name)
    (sqlite / "binding.gyp").unlink()
    if target.startswith("linux-"):
        strip = shutil.which("strip")
        if strip is None:
            raise ValueError("strip is required to reduce the native Linux payload")
        for addon in (sqlite / "build/Release/node_sqlite3.node", runtime / "native/build/Release/session_fs.node"):
            subprocess.run([strip, "--strip-debug", addon], check=True)


def assert_runtime(node: Path, runtime: Path, env: dict[str, str]) -> None:
    """Verify the installed production package graph and its three native entry points."""
    program = '''
      const { createRequire } = require('node:module');
      const load = createRequire(require('node:path').join(process.cwd(), 'package.json'));
      const sqlite = load('sqlite3');
      const session = load('./native/build/Release/session_fs.node');
      console.log('Checking native session locks and descriptor identity');
      const fs = require('node:fs'), path = require('node:path');
      const hold = fs.mkdtempSync(path.join(process.cwd(), '.native-lock-'));
      const name = path.join(hold, 'lock');
      const first = fs.openSync(name, 'wx+'), second = fs.openSync(name, 'r+');
      try {
        if (!session.lock(first, false) || session.lock(second, false)) throw new Error('native lock did not exclude a second handle');
        session.lock(first, true);
        if (!session.lock(second, false)) throw new Error('native lock could not be reacquired');
        session.lock(second, true);
        console.log('Native session locks acquired and released');
        if (process.platform !== 'linux' && path.relative(name, session.descriptorPath(first))) throw new Error('native file identity did not match its opened path');
        if (process.platform === 'win32' && session.windowsEntry(name) !== 1) throw new Error('expected a regular local Windows file');
      } finally {
        fs.closeSync(second);
        fs.closeSync(first);
        fs.rmSync(hold, { recursive: true, force: true });
      }
      console.log('Checking native SQLite and image encoding');
      const database = new sqlite.Database(':memory:');
      database.get('select 42 as answer', (error, row) => {
        if (error || row.answer !== 42) throw error ?? new Error('SQLite probe failed');
        database.close();
      });
      load('sharp')({create:{width:1,height:1,channels:3,background:'black'}}).png().toBuffer()
        .then(bytes => { if (bytes.length < 10) throw new Error('raster probe failed'); })
        .catch(error => { console.error(error); process.exitCode = 1; });
    '''
    subprocess.run([node, "--eval", program], check=True, cwd=runtime, env=env, timeout=30)
    subprocess.run([node, "--check", runtime / "src/gateway/pilot.ts"], check=True, env=env, timeout=30)


def build(
    archive: Path, output: Path, *, report_path: Path | None = None,
    headers: Path | None = None, import_library: Path | None = None,
) -> Path:
    target = native_target()
    if output.exists() or output.resolve() != output:
        raise ValueError("Choose a new canonical TypeScript bundle directory")
    version = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
    source = ROOT / "packages/runtime-ts"
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".typescript-bundle-", dir=output.parent) as scratch:
        work = Path(scratch)
        distribution = extract_node(archive, work, target)
        windows = target.startswith("win32-")
        node = distribution / ("node.exe" if windows else "bin/node")
        npm = distribution / ("node_modules" if windows else "lib/node_modules") / "npm/bin/npm-cli.js"
        environment = {
            **os.environ,
            "PATH": str(node.parent) + os.pathsep + os.environ.get("PATH", ""),
            "SHARP_IGNORE_GLOBAL_LIBVIPS": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        observed = subprocess.check_output([node, "--version"], env=environment, text=True).strip()
        if observed != f"v{NODE_VERSION}":
            raise ValueError("The native Node.js version does not match the archive")
        bundle = work / "bundle"
        runtime = bundle / "packages/runtime-ts"
        runtime.mkdir(parents=True)
        for name in ("package.json", "package-lock.json"):
            shutil.copyfile(source / name, runtime / name)
        for name in ("src", "resources"):
            shutil.copytree(source / name, runtime / name)
        shutil.copytree(ROOT / "packages/client-events", bundle / "packages/client-events", ignore=shutil.ignore_patterns("node_modules"))
        native = runtime / "native"
        native.mkdir()
        for name in ("binding.gyp", "session_fs.cc"):
            shutil.copyfile(source / "native" / name, native / name)
        subprocess.run([node, npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], check=True, cwd=runtime, env=environment)
        node_gyp = runtime / "node_modules/node-gyp/bin/node-gyp.js"
        sqlite = runtime / "node_modules/sqlite3"
        header_root = node_headers(distribution, work, windows=windows, headers=headers, import_library=import_library)
        for addon in (native, sqlite):
            subprocess.run([node, node_gyp, "rebuild", "--directory", addon, f"--nodedir={header_root}"], check=True, cwd=runtime, env=environment)
        # Preserve only the native outputs and let the lockfile drive production pruning.
        sqlite_binary = work / "node_sqlite3.node"
        shutil.copyfile(sqlite / "build/Release/node_sqlite3.node", sqlite_binary)
        session_binary = work / "session_fs.node"
        shutil.copyfile(native / "build/Release/session_fs.node", session_binary)
        shutil.rmtree(native)
        shutil.rmtree(sqlite / "build")
        subprocess.run([node, npm, "prune", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund"], check=True, cwd=runtime, env=environment)
        shutil.rmtree(runtime / "node_modules/.bin", ignore_errors=True)
        for binary, directory in ((sqlite_binary, sqlite), (session_binary, native)):
            destination = directory / "build/Release"
            destination.mkdir(parents=True, exist_ok=True)
            shutil.copy2(binary, destination / binary.name)
        compact_production_modules(runtime, target)
        shutil.copy2(node, bundle / node_filename(target))
        shutil.copyfile(distribution / ("LICENSE" if (distribution / "LICENSE").is_file() else "LICENSE.txt"), bundle / "NODE-LICENSE.txt")
        abi = native_report(bundle, target)
        native_env = {
            **{name: value for name, value in os.environ.items() if name.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC"}},
            "HOME": str(work), "USERPROFILE": str(work), "PATH": "", "SHARP_IGNORE_GLOBAL_LIBVIPS": "1",
        }
        executable = bundle / node_filename(target)
        assert_runtime(executable, runtime, native_env)
        node_size, node_digest = executable.stat().st_size, sha256_file(executable)
        with executable.open("rb") as source_binary, lzma.open(bundle / NODE_PAYLOAD, "xb") as compressed:
            shutil.copyfileobj(source_binary, compressed, length=1024 * 1024)
        executable.unlink()
        files = {name: sha256_file(path) for name, path in payload_files(bundle).items()}
        manifest = {
            "schema_version": 1, "version": version, "target": target, "node_version": NODE_VERSION,
            "node_archive_sha256": NODE_ARCHIVES[target][1], "node_sha256": node_digest,
            "node_size": node_size, "files": files,
        }
        encoded = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode()
        file_inventory(encoded, version=version, target=target)
        (bundle / MANIFEST).write_bytes(encoded)
        bundle.rename(output)
    if report_path is not None:
        with report_path.open("x", encoding="utf-8") as stream:
            json.dump({"target": target, "node_version": NODE_VERSION, "version": version, "native": abi}, stream, indent=2)
            stream.write("\n")
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node-archive", type=Path, required=True)
    parser.add_argument("--node-headers", type=Path, help="Pinned Node.js headers archive on Windows")
    parser.add_argument("--node-import-library", type=Path, help="Pinned Node.js x64 node.lib on Windows")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    print(build(
        args.node_archive.resolve(strict=True), args.output.absolute(), report_path=args.report,
        headers=args.node_headers, import_library=args.node_import_library,
    ))


if __name__ == "__main__":
    main()
