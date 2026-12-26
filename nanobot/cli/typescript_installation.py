"""Read the owning Python installation once for an explicitly selected TS process.

No gateway, profile configuration, channel runtime or package command is invoked.
The result contains metadata only and grants no filesystem or execution authority.
"""
from __future__ import annotations

import hashlib
import importlib.util
import os
import platform
import shutil
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from packaging.tags import sys_tags

import nanobot
from nanobot import __version__
from nanobot.installation_receipt import RECEIPT_NAME
from nanobot.optional_features import extra_installed
from nanobot.update_channel import read_update_channel
from nanobot.update_manager import read_manager_policy


def _installation_method() -> str | None:
    """Classify verified local installation receipts without invoking a manager."""
    root = Path(nanobot.__file__).resolve().parent.parent
    if Path("/.dockerenv").exists() or os.environ.get("RENDER") == "true":
        return "container"
    if (root / "pyproject.toml").is_file() and (root / "tui/package.json").is_file():
        return "source"
    prefix = Path(sys.prefix).resolve()
    for manager, filename in (("uv", "uv-receipt.toml"), ("pipx", "pipx_metadata.json")):
        path = prefix / filename
        if path.exists():
            try:
                if path.is_symlink() or path.stat().st_nlink > 1:
                    return None
                with path.open("rb") as stream:
                    raw = stream.read(1024 * 1024 + 1)
                if len(raw) > 1024 * 1024:
                    return None
                read_manager_policy(prefix, manager, hashlib.sha256(raw).hexdigest())
                return manager
            except (OSError, ValueError):
                return None
    if sys.prefix == sys.base_prefix:
        return "system"
    return "managed" if (prefix / RECEIPT_NAME).is_file() else "pip"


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
        "installation_method": _installation_method(),
        "python_version": platform.python_version(),
        "python_executable_sha256": hashlib.sha256(sys.executable.encode()).hexdigest(),
        "supported_tags": [str(tag) for tag in sys_tags()],
        "pip_available": importlib.util.find_spec("pip") is not None,
        "uv_available": shutil.which("uv") is not None,
        "feature_support": support,
        "update_channel": selection.model_dump(),
    }


def inspect_typescript_oauth_backends() -> list[str]:
    """Observe backend dependencies without loading a token store or provider."""
    available = ["xai_grok"]
    if importlib.util.find_spec("oauth_cli_kit") is not None:
        available.extend(("openai_codex", "github_copilot"))
    return available
