"""Runtime selection and private compatibility metadata for a Python instance."""

from __future__ import annotations

import json
import stat
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import cast

from nanobot.installation_lock import file_access
from nanobot.utils.atomic_file import atomic_write_lines, read_atomic_bytes

_MAX_RECEIPT_BYTES = 128 * 1024
_PILOT_MARKER = ".typescript-pilot.json"
_PILOT_SELECTION_ERROR = (
    "This copied profile is owned by the TypeScript pilot. Python runtime access is disabled. "
    "Select --runtime typescript --pilot-profile."
)


class RuntimeOwnershipError(ValueError):
    """The selected Python runtime cannot own this profile."""


def _require_python_paths(paths: tuple[Path, ...]) -> None:
    roots: set[Path] = set()
    for candidate in paths:
        absolute = candidate.expanduser().absolute()
        for selected in (absolute, absolute.resolve()):
            roots.add(selected)
            for root in selected.parents:
                if selected.relative_to(root).parts[0] in {"config", "state", "workspace"}:
                    roots.add(root)
    for root in roots:
        marker = root / "config" / _PILOT_MARKER
        if marker.exists() or marker.is_symlink():
            raise RuntimeOwnershipError(_PILOT_SELECTION_ERROR)


def require_python_profile(config: Path) -> None:
    marker = config.expanduser().resolve().parent / _PILOT_MARKER
    if marker.exists() or marker.is_symlink():
        raise RuntimeOwnershipError(_PILOT_SELECTION_ERROR)
    _require_python_paths((config,))


def require_python_workspace(workspace: Path) -> None:
    from nanobot.config.paths import DREAM_CURSOR_PATH, MEMORY_CURSOR_PATH, MEMORY_JOURNAL_PATH

    managed = (
        ".nanobot", "memory", "memory/MEMORY.md", "memory/HISTORY.md", "memory/wiki",
        MEMORY_JOURNAL_PATH, MEMORY_CURSOR_PATH, DREAM_CURSOR_PATH,
        "cron", "cron/jobs.json", "triggers", "triggers/triggers.json", "triggers/inbox",
        "triggers/processing", "triggers/failed", "triggers/runs", ".nanobot/workspace-id",
    )
    _require_python_paths((workspace, *(workspace / part for part in managed)))


def require_python_storage(
    config: Path, workspace: Path, *, home: Path | None = None, data_dir: Path | None = None,
) -> None:
    from nanobot.config.home import get_home_path
    from nanobot.data_access import profile_data_paths

    require_python_profile(config)
    require_python_workspace(workspace)
    _require_python_paths(profile_data_paths(
        home=home or get_home_path(), data_dir=data_dir or config.expanduser().resolve().parent,
        config=config, workspace=workspace,
    ))


@contextmanager
def python_profile_write(config: Path, workspace: Path | None = None) -> Generator[None]:
    """Guard a standalone Python command before its first profile mutation."""
    from nanobot.config.home import get_home_path
    from nanobot.data_access import data_access, profile_data_paths

    selected = config.expanduser().resolve()
    if workspace is None:
        require_python_profile(config)
        paths = (selected, selected.parent / "auth")
    else:
        require_python_storage(config, workspace)
        paths = profile_data_paths(home=get_home_path(), data_dir=selected.parent,
                                   config=selected, workspace=workspace)
    with data_access(paths):
        yield


def _tool_receipt(config: Path) -> Path:
    path = config.expanduser().resolve()
    return path.with_name(f".{path.name}.python-tools.json")


def _installed_tool_names() -> tuple[str, ...]:
    from nanobot.agent.tools.loader import declared_tool_entry_points

    return tuple(sorted({entry.name for entry in declared_tool_entry_points()}))


def _recorded_tool_names(config: Path) -> tuple[str, ...]:
    receipt = _tool_receipt(config)
    try:
        info = receipt.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("A Python tool requirement receipt has an unsupported identity")
        data = read_atomic_bytes(receipt, max_bytes=_MAX_RECEIPT_BYTES + 1)
    except FileNotFoundError:
        return ()
    if len(data) > _MAX_RECEIPT_BYTES:
        raise ValueError("A Python tool requirement receipt exceeds its size limit")
    value: object = json.loads(data)
    if isinstance(value, list):
        names = cast(list[object], value)
        if all(isinstance(name, str) for name in names):
            return tuple(cast(list[str], names))
    raise ValueError("Invalid Python tool requirement receipt")


def python_tool_requirements(config: Path) -> bool:
    """Match the Python loader's default discovery and the original profile's observed dependencies."""
    return bool(_installed_tool_names() or _recorded_tool_names(config))


def require_typescript_tool_compatibility(config: Path) -> None:
    if python_tool_requirements(config):
        raise ValueError("This instance depends on nanobot.tools. Select --runtime python with its original configuration.")


def require_python_tool_dependencies(config: Path, names: tuple[str, ...] | None = None) -> None:
    available = _installed_tool_names() if names is None else names
    missing = sorted(set(_recorded_tool_names(config)) - set(available))
    if missing:
        raise RuntimeOwnershipError("Required nanobot.tools entry points are unavailable: " + ", ".join(missing))


def record_python_tool_requirements(config: Path, observed: tuple[str, ...]) -> None:
    if not observed:
        require_python_tool_dependencies(config, observed)
        return
    receipt = _tool_receipt(config)
    with file_access(receipt.with_suffix(".lock"), exclusive=True):
        require_python_tool_dependencies(config, observed)
        names = tuple(sorted(set(observed)))
        if names != _recorded_tool_names(config):
            atomic_write_lines(receipt, [json.dumps(names, ensure_ascii=False)])
