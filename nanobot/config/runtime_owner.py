"""Runtime selection and private compatibility metadata for a Python instance."""

from __future__ import annotations

import json
import stat
from pathlib import Path
from typing import cast

from nanobot.utils.atomic_file import atomic_write_lines, read_atomic_bytes

_MAX_RECEIPT_BYTES = 128 * 1024
_PILOT_MARKER = ".typescript-pilot.json"
_PILOT_SELECTION_ERROR = "This copied profile is owned by the TypeScript pilot; select --runtime typescript --pilot-profile"


def require_python_profile(config: Path) -> None:
    marker = config.expanduser().resolve().parent / _PILOT_MARKER
    if marker.exists() or marker.is_symlink():
        raise ValueError(_PILOT_SELECTION_ERROR)


def require_python_workspace(workspace: Path) -> None:
    selected = workspace.expanduser().resolve()
    for root in (selected, *selected.parents):
        if selected != root and not selected.is_relative_to(root / "workspace"):
            continue
        marker = root / "config" / _PILOT_MARKER
        if marker.exists() or marker.is_symlink():
            raise ValueError(_PILOT_SELECTION_ERROR)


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


def record_python_tool_requirements(config: Path) -> None:
    names = _installed_tool_names()
    receipt = _tool_receipt(config)
    if receipt.is_symlink():
        raise ValueError("A Python tool requirement receipt has an unsupported identity")
    if names or receipt.exists():
        atomic_write_lines(receipt, [json.dumps(names, ensure_ascii=False)])
