"""Foreground launcher for an explicitly selected, privately installed TS pilot."""
from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path


def is_legacy_pilot_installation() -> bool:
    import nanobot

    root = Path(nanobot.__file__).resolve().parents[2]
    return (root / "installation.json").is_file()


def _installed_pilot_root(profile: Path) -> Path:
    import nanobot

    root = Path(nanobot.__file__).resolve().parents[2]
    installation = root / "installation.json"
    if not installation.is_file() or installation.is_symlink():
        raise ValueError("TypeScript requires the private installed pilot; build it with scripts/install_ts_gateway_pilot.py")
    if not profile.is_absolute() or profile.resolve() != profile or profile.is_symlink():
        raise ValueError("Select an explicit canonical pilot.json")
    return root


def _pilot_environment(profile: Path) -> dict[str, str]:
    environment = {"HOME": str(profile.parent), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}
    os.environ.clear()
    os.environ.update(environment)
    return environment


def _observe_installation(root: Path) -> object:
    from nanobot.cli.typescript_installation import inspect_typescript_installation

    catalog = json.loads((root / "packages/runtime-ts/src/gateway/feature-catalog.json").read_text())
    return inspect_typescript_installation({item["row"]["name"]: item["dependencies"] for item in catalog})


def run_private_pilot(profile: Path, *, port: int | None = None) -> None:
    from nanobot.config.runtime_owner import require_typescript_tool_compatibility
    from nanobot.data_access import data_access

    root = _installed_pilot_root(profile)
    raw = json.loads(profile.read_text())
    target = raw["target"]
    source_config = Path(raw["source"]["configRoot"]) / "config.json"
    require_typescript_tool_compatibility(source_config)
    private_home = profile.parent
    # The lease namespace belongs to the private home. The runtime inherits
    # no host account, proxy, config or runtime selector.
    environment = _pilot_environment(profile)
    observed = _observe_installation(root)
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


def queue_private_pilot_trigger(profile: Path, trigger_id: str, content: str) -> None:
    if not content.strip() or len(content.encode("utf-8")) > 64_000:
        raise ValueError("A non-empty trigger message of at most 64,000 bytes is required")
    if not is_legacy_pilot_installation():
        from nanobot.cli.typescript_gateway import TypeScriptProfile, queue_packaged_trigger

        queue_packaged_trigger(TypeScriptProfile.open(profile), trigger_id, content)
        return
    root = _installed_pilot_root(profile)
    environment = _pilot_environment(profile)
    observed = _observe_installation(root)
    command = [str(root / "node"), "--disable-warning=ExperimentalWarning", str(root / "packages/runtime-ts/src/gateway/pilot-trigger.ts"), str(profile)]
    payload = {"observation": observed, "trigger": trigger_id, "content": content}
    # This explicit queue writer participates in the trigger lock shared with
    # the running Node gateway. It cannot acquire the gateway runtime lease.
    with tempfile.TemporaryFile(dir=profile.parent) as pending:
        pending.write(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
        pending.seek(0)
        os.dup2(pending.fileno(), 0)
        os.chdir(profile.parent)
        os.execve(command[0], command, environment)
