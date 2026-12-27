"""An explicit local-client resource scope, independent of gateway execution."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import stat
from pathlib import Path
from typing import Any

from nanobot.cli.typescript_windows_profile import check_windows_pilot_acl
from nanobot.config.runtime_owner import RuntimeOwnershipError
from nanobot.webui.remote_instances import RemoteInstances
from nanobot.webui.remote_ssh import RemoteError


class ResourceScopeError(ValueError):
    pass


class ScopedRemoteInstances:
    """Keep local SSH state and credentials inside a separately selected root."""

    def __init__(self, root: Path, gateway_id: str) -> None:
        if not root.is_absolute() or root.resolve() != root:
            raise ResourceScopeError("local_resource_scope_invalid")
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.root = root
        self._identity = (root.stat().st_dev, root.stat().st_ino)
        self._audit()
        self.ssh = root / ".ssh"
        self.ssh.mkdir(mode=0o700, exist_ok=True)
        self.effective = self.ssh / "effective"
        self.effective.mkdir(mode=0o700, exist_ok=True)
        self.defaults = ("Host *\n  IdentityAgent none\n  IdentitiesOnly yes\n  IdentityFile none\n"
                         f"  UserKnownHostsFile {json.dumps(str(self.ssh / 'known_hosts'))}\n"
                         "  GlobalKnownHostsFile none\n")
        self.default_config = self.ssh / "config"
        if not self.default_config.exists():
            fd = os.open(self.default_config, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as stream:
                stream.write(self.defaults)
        self.manager = RemoteInstances(root, local_gateway_id=gateway_id)

    def _audit(self) -> None:
        info = self.root.lstat()
        windows = os.name == "nt"
        if not stat.S_ISDIR(info.st_mode) or not windows and info.st_mode & 0o077 or (info.st_dev, info.st_ino) != self._identity:
            raise ResourceScopeError("local_resource_scope_changed")
        self._private_windows_acl((self.root,))
        entries: list[Path] = []
        count = 0
        for path in self.root.rglob("*"):
            count += 1
            if count > 10000:
                raise ResourceScopeError("local_resource_scope_capacity")
            info = path.lstat()
            private_socket = (not windows and stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid()
                              and path.parent.parent == self.root / ".tmp"
                              and path.parent.name.startswith("nb-ssh-") and path.name == "s")
            if path.resolve() != path or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) or private_socket):
                raise ResourceScopeError("local_resource_alias_denied")
            if stat.S_ISREG(info.st_mode) and info.st_nlink != 1:
                raise ResourceScopeError("local_resource_alias_denied")
            if windows:
                entries.append(path)
        self._private_windows_acl(entries)

    @staticmethod
    def _private_windows_acl(paths: list[Path] | tuple[Path, ...]) -> None:
        try:
            check_windows_pilot_acl(paths)
        except RuntimeOwnershipError as error:
            raise ResourceScopeError("local_resource_scope_changed") from error

    def _file(self, raw: str) -> Path:
        path = Path(raw)
        if any(char in raw for char in "\0\r\n") or not path.is_absolute() or path.resolve() != path or not path.is_relative_to(self.root):
            raise ResourceScopeError("local_resource_path_denied")
        try:
            info = path.lstat()
        except FileNotFoundError:
            return path
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ResourceScopeError("local_resource_alias_denied")
        self._private_windows_acl((path,))
        return path

    def _ssh_config(self, raw: str, visited: set[Path] | None = None) -> None:
        path = self._file(raw)
        seen = visited if visited is not None else set()
        if path in seen:
            return
        if len(seen) >= 64:
            raise ResourceScopeError("local_resource_scope_capacity")
        seen.add(path)
        try:
            with path.open("rb") as stream:
                data = stream.read(1024 * 1024 + 1)
        except FileNotFoundError:
            return
        if len(data) > 1024 * 1024:
            raise ResourceScopeError("local_resource_scope_capacity")
        for line in data.decode("utf-8").splitlines():
            match = re.match(r"^\s*([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$", line)
            if not match:
                continue
            name = match[1].lower()
            values = shlex.split(match[2], comments=True)
            if name in {"proxycommand", "localcommand", "knownhostscommand", "pkcs11provider", "securitykeyprovider", "match", "proxyjump"}:
                raise ResourceScopeError("local_resource_command_denied")
            if name in {"identityfile", "certificatefile", "userknownhostsfile", "globalknownhostsfile", "identityagent", "include"}:
                for value in values:
                    if value.lower() == "none":
                        continue
                    # OpenSSH expands ~ and %d from the OS account, not HOME.
                    # Relative Include also uses the OS account's .ssh directory.
                    if not Path(value).is_absolute() or any(char in value for char in "~%$"):
                        raise ResourceScopeError("local_resource_path_denied")
                    candidate = Path(value)
                    if any(char in str(candidate) for char in "*?["):
                        raise ResourceScopeError("local_resource_include_requires_explicit_path")
                    target = self._file(str(candidate))
                    if name == "include":
                        self._ssh_config(str(target), seen)

    def _hardened_config(self, raw: str) -> str:
        self._ssh_config(raw)
        path = self._file(raw)
        if (path == self.default_config or path.parent == self.effective) and path.read_text().startswith(self.defaults):
            return raw
        # Defaults precede Include: private keys may append, but OS-account default
        # identities, agents and known_hosts can never become an implicit fallback.
        target = self.effective / (hashlib.sha256(raw.encode()).hexdigest() + ".conf")
        self._file(str(target))
        target.write_text(self.defaults + "  Include " + json.dumps(raw) + "\n")
        target.chmod(0o600)
        return str(target)

    def _profile(self, profile: dict[str, Any]) -> dict[str, Any]:
        result = dict(profile)
        config = result.get("ssh_config", "")
        identity = result.get("identity_file", "")
        if not isinstance(config, str) or not isinstance(identity, str):
            raise ResourceScopeError("local_resource_path_denied")
        result["ssh_config"] = self._hardened_config(config or str(self.default_config))
        if identity:
            self._file(identity)
        return result

    async def call(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        self._audit()
        # Saved records are local resources too; an edited file cannot borrow a host key.
        for profile in self.manager._read().values():
            if not profile.ssh_config and not profile.pair_id:
                raise ResourceScopeError("local_resource_explicit_ssh_config_required")
            if profile.identity_file:
                self._file(profile.identity_file)
            if profile.ssh_config:
                self._ssh_config(profile.ssh_config)
            if profile.ssh_config and not Path(profile.ssh_config).read_text().startswith(self.defaults):
                raise ResourceScopeError("local_resource_ssh_defaults_required")
        if operation == "snapshot":
            return self.manager.snapshot()
        if operation == "health":
            checks = payload.get("check", [])
            if not isinstance(checks, list) or any(not isinstance(value, str) for value in checks):
                raise RemoteError("invalid_health_check")
            return await self.manager.health(set(checks))
        data = dict(payload)
        if "identity_file" in data:
            if not isinstance(data["identity_file"], str):
                raise ResourceScopeError("local_resource_path_denied")
            if data["identity_file"]:
                self._file(data["identity_file"])
        if "ssh_config" in data:
            if not isinstance(data["ssh_config"], str):
                raise ResourceScopeError("local_resource_path_denied")
            data["ssh_config"] = self._hardened_config(data["ssh_config"] or str(self.default_config))
        if "profile" in data:
            if not isinstance(data["profile"], dict):
                raise RemoteError("invalid_profile")
            data["profile"] = self._profile(data["profile"])
        if operation == "discover":
            config = data.get("ssh_config", "")
            if not isinstance(config, str):
                raise RemoteError("invalid_profile")
            data["ssh_config"] = self._hardened_config(config or str(self.default_config))
        result = await self.manager.action(operation, data)
        if operation == "pick_file" and result.get("path"):
            self._file(result["path"])
        if operation in {"pair_finish", "pair_route"}:
            for profile in self.manager._read().values():
                if profile.pair_id and profile.ssh_config:
                    path = self._file(profile.ssh_config)
                    self._ssh_config(str(path))
                    text = path.read_text()
                    if not text.startswith(self.defaults):
                        path.write_text(self.defaults + text)
                        path.chmod(0o600)
        self._audit()
        return result

    async def close(self) -> None:
        await self.manager.close()
