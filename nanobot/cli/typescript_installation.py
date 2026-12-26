"""Read the owning Python installation once for an explicitly selected TS process.

No gateway, profile configuration, channel runtime or package command is invoked.
The result contains metadata only and grants no filesystem or execution authority.
"""
from __future__ import annotations

import hashlib
import importlib.util
import platform
import shutil
import sys
from collections.abc import Mapping, Sequence
from typing import Any

from packaging.tags import sys_tags

from nanobot import __version__
from nanobot.optional_features import extra_installed
from nanobot.update_channel import read_update_channel


def inspect_typescript_installation(
    dependencies: Mapping[str, Sequence[str] | None],
) -> dict[str, Any]:
    """Inspect actual distribution requirements; never infer installation from configuration."""
    if len(dependencies) > 128:
        raise ValueError("Too many installation feature descriptors")
    support: dict[str, bool] = {}
    for name, requirements in dependencies.items():
        if not isinstance(name, str) or not name or len(name) > 80:
            raise ValueError("Invalid installation feature descriptor")
        if requirements is not None and (len(requirements) > 128 or any(not isinstance(raw, str) or len(raw) > 4096 for raw in requirements)):
            raise ValueError("Invalid installation requirements")
        support[name] = extra_installed(name, list(requirements) if requirements is not None else None)
    selection = read_update_channel()
    return {
        "schema_version": 1,
        "version": __version__,
        "python_version": platform.python_version(),
        "python_executable_sha256": hashlib.sha256(sys.executable.encode()).hexdigest(),
        "supported_tags": [str(tag) for tag in sys_tags()],
        "pip_available": importlib.util.find_spec("pip") is not None,
        "uv_available": shutil.which("uv") is not None,
        "feature_support": support,
        "update_channel": selection.model_dump(),
    }
