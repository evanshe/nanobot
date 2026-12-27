"""Install a private Linux x64 same-checkout pilot, without publishing or downloads.

Requires freshly built WebUI and TUI, prepared runtime dependencies and Node 24.22.3.
The normal nanobot installation and Python default are untouched.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import venv
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def install(destination: Path, node: Path) -> Path:
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("Private pilot installation is verified only on Linux x64")
    if not destination.is_absolute() or destination.resolve() != destination or destination.exists():
        raise ValueError("Select a new canonical absolute installation directory")
    node = node.resolve(strict=True)
    if subprocess.check_output([node, "--version"], text=True).strip() != "v24.22.3":
        raise ValueError("Private pilot requires Node 24.22.3")
    uv = shutil.which("uv")
    if uv is None:
        raise ValueError("The offline wheel installer uv is required")
    for required in (ROOT / "nanobot/web/dist/index.html", ROOT / "tui/dist/nanobot-tui-linux-x64", ROOT / "packages/runtime-ts/native/build/Release/session_fs.node"):
        if not required.is_file():
            raise ValueError(f"Build the actual same-checkout artifact first: {required}")
    tui_artifact = ROOT / "tui/dist/nanobot-tui-linux-x64"
    tui_build = json.loads(tui_artifact.with_suffix(".size.json").read_text())
    if tui_build.get("bunVersion") != "1.3.13" or tui_build.get("sha256") != digest(tui_artifact):
        raise ValueError("Rebuild the same-checkout TUI with pinned Bun 1.3.13")
    destination.mkdir(mode=0o700, parents=True)
    try:
        private_env = destination / "python-env"
        venv.EnvBuilder(with_pip=False, symlinks=False).create(private_env)
        (private_env / "lib64").unlink(missing_ok=True)
        python = private_env / "bin/python"
        with tempfile.TemporaryDirectory(prefix="nanobot-pilot-wheel-") as scratch:
            environment = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "NANOBOT_SKIP_WEBUI_BUILD": "1", "UV_CACHE_DIR": scratch + "/cache"}
            wheel = subprocess.check_output([sys.executable, "-c", "import hatchling.build,sys;print(hatchling.build.build_wheel(sys.argv[1]))", scratch], cwd=ROOT, env=environment, text=True).strip().splitlines()[-1]
            subprocess.run([uv, "pip", "install", "--target", str(destination / "python"), "--no-index", "--no-deps", "--no-compile-bytecode", str(Path(scratch) / wheel)], check=True, env=environment)
            shutil.copy2(Path(scratch) / wheel, destination / wheel)
        # Copy the already installed dependency environment offline. No editable
        # path hook, checkout package, development runtime or user config is used.
        dependencies = Path(sysconfig.get_paths()["purelib"])
        ignored = {"nanobot", "nodejs_wheel", "basedpyright"}
        for entry in dependencies.iterdir():
            if entry.name in ignored or entry.name.startswith(("__editable__", "nanobot_ai-", "nodejs_wheel-", "basedpyright-")) or entry.suffix == ".pth" or entry.name == "__pycache__":
                continue
            target = destination / "python" / entry.name
            if target.exists():
                continue
            if entry.is_dir():
                shutil.copytree(entry, target, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            elif entry.is_file():
                shutil.copy2(entry, target)
        site = subprocess.check_output([python, "-I", "-c", "import sysconfig;print(sysconfig.get_paths()['purelib'])"], text=True).strip()
        (Path(site) / "nanobot-private-pilot.pth").write_text(str(destination / "python") + "\n")
        runtime = destination / "packages/runtime-ts"
        runtime.mkdir(parents=True)
        for name in ("src", "resources", "node_modules"):
            shutil.copytree(ROOT / "packages/runtime-ts" / name, runtime / name, ignore=shutil.ignore_patterns(".bin", "__pycache__", "*.pyc", ".cache"))
        shutil.copytree(ROOT / "packages/client-events", destination / "packages/client-events", ignore=shutil.ignore_patterns("node_modules"))
        shutil.copy2(ROOT / "packages/runtime-ts/package.json", runtime / "package.json")
        native = runtime / "native/build/Release"
        native.mkdir(parents=True)
        shutil.copy2(ROOT / "packages/runtime-ts/native/build/Release/session_fs.node", native / "session_fs.node")
        shutil.copy2(node, destination / "node")
        shutil.copy2(ROOT / "tui/dist/nanobot-tui-linux-x64", destination / "nanobot-tui")
        (destination / "nanobot").write_text(f"#!{python} -IB\nfrom nanobot.cli.entry import main\nmain()\n")
        (destination / "nanobot").chmod(0o700)
        assets = {str(path.relative_to(destination / "python/nanobot/web/dist")): digest(path) for path in (destination / "python/nanobot/web/dist").rglob("*") if path.is_file()}
        for path in destination.rglob("*"):
            if path.is_symlink():
                raise ValueError(f"Installation contains an alias: {path}")
            if path.is_dir():
                path.chmod(0o700)
            else:
                path.chmod(0o700 if os.access(path, os.X_OK) else 0o600)
        files = {str(path.relative_to(destination)): digest(path) for path in destination.rglob("*") if path.is_file()}
        version = subprocess.check_output([python, "-IB", "-c", "import nanobot;print(nanobot.__version__)"], text=True).strip()
        manifest = {"schema_version": 1, "kind": "nanobot-private-typescript-pilot", "version": version, "node_version": "v24.22.3", "python_executable": str(python), "python_sha256": digest(python), "assets": assets, "files": files, "wheel": wheel, "tui": {"path": "nanobot-tui", "sha256": digest(destination / "nanobot-tui")}}
        path = destination / "installation.json"
        path.write_text(json.dumps(manifest, indent=2) + "\n")
        path.chmod(0o600)
        return path
    except BaseException:
        shutil.rmtree(destination)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--destination", type=Path, required=True)
    parser.add_argument("--node", type=Path, required=True)
    options = parser.parse_args()
    print(install(options.destination, options.node))
