"""Foreground launcher for an explicitly selected, privately installed TS pilot."""
from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path


def run_private_pilot(profile: Path, *, port: int | None = None) -> None:
    import nanobot
    from nanobot.cli.typescript_installation import inspect_typescript_installation
    from nanobot.data_access import data_access

    root = Path(nanobot.__file__).resolve().parents[2]
    installation = root / "installation.json"
    if not installation.is_file() or installation.is_symlink():
        raise ValueError("TypeScript requires the private installed pilot; build it with scripts/install_ts_gateway_pilot.py")
    if not profile.is_absolute() or profile.resolve() != profile or profile.is_symlink():
        raise ValueError("Select an explicit canonical pilot.json")
    raw = json.loads(profile.read_text())
    target = raw["target"]
    private_home = profile.parent
    environment = {"HOME": str(private_home), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}
    # The lease namespace itself belongs to the selected private home. The child
    # never inherits an account credential, proxy, config or runtime selector.
    os.environ.clear()
    os.environ.update(environment)
    catalog = json.loads((root / "packages/runtime-ts/src/gateway/feature-catalog.json").read_text())
    observed = inspect_typescript_installation({item["row"]["name"]: item["dependencies"] for item in catalog})
    command = [str(root / "node"), "--disable-warning=ExperimentalWarning", str(root / "packages/runtime-ts/src/gateway/pilot.ts"), str(profile)]
    if port is not None:
        command.append(str(port))
    with data_access(tuple(Path(target[name]) for name in ("configRoot", "stateRoot", "workspaceRoot")), updating=True) as lease:
        # Replace this dedicated launcher rather than leaving a writable Node
        # child behind a parent-owned lease. SIGKILL and ordinary signals now
        # release the runtime and its own OS descriptors together.
        with tempfile.TemporaryFile(dir=private_home) as observation:
            observation.write((json.dumps(observed) + "\n").encode())
            observation.seek(0)
            os.dup2(observation.fileno(), 0)
            os.chdir(private_home)
            with lease.inherit_for_exec():
                os.execve(command[0], command, environment)
