"""Apply and verify Windows ACLs for copied TypeScript profile secrets."""

from __future__ import annotations

import json
import os
import stat
import subprocess
from collections.abc import Sequence
from pathlib import Path

from nanobot.config.runtime_owner import RuntimeOwnershipError

_ACL_SCRIPT = """
$ErrorActionPreference = 'Stop'
$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($owner.Value, 'S-1-5-18', 'S-1-5-32-544')
foreach ($path in ($env:NANOBOT_PILOT_PATHS | ConvertFrom-Json)) {
    $acl = Get-Acl -LiteralPath $path
    if ($env:NANOBOT_PILOT_LIMIT_ACL -eq '1') {
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($old in $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])) {
            $acl.RemoveAccessRuleSpecific($old)
        }
        $acl.SetOwner($owner)
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
            $owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $path -AclObject $acl
        $acl = Get-Acl -LiteralPath $path
    }
    if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) { exit 1 }
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) { exit 1 }
    }
}
"""


def require_windows_local_storage(path: Path) -> None:
    """Reject Win32 device/stream names and objects outside ordinary local files."""
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes

    drive = path.drive
    if len(drive) != 2 or drive[1] != ":" or any(
        ":" in part or part.endswith((".", " ")) or Path(part).is_reserved() for part in path.parts[1:]
    ):
        raise RuntimeOwnershipError("Windows pilot paths must use canonical files on a local drive")
    drive_type = ctypes.WinDLL("kernel32", use_last_error=True).GetDriveTypeW
    drive_type.argtypes = [wintypes.LPCWSTR]
    drive_type.restype = wintypes.UINT
    if drive_type(path.anchor) != 3:  # DRIVE_FIXED
        raise RuntimeOwnershipError("Windows pilot storage requires a fixed local drive")
    for entry in (*reversed(path.parents), path):
        try:
            info = entry.lstat()
        except FileNotFoundError:
            continue
        if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise RuntimeOwnershipError("Windows pilot storage cannot traverse reparse points")


def check_windows_pilot_acl(paths: Sequence[Path], *, limit_acl: bool = False) -> None:
    """Keep the current user, local administrators and SYSTEM as the trusted owners."""
    if os.name != "nt" or not paths:
        return
    system = os.environ.get("SYSTEMROOT", "")
    if not system or not Path(system).is_absolute():
        raise RuntimeOwnershipError("Windows needs a system directory to verify the private TypeScript profile ACL")
    shell = Path(system) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    try:
        subprocess.run(
            [shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", _ACL_SCRIPT],
            env={**os.environ, "NANOBOT_PILOT_PATHS": json.dumps([str(path) for path in paths]),
                 "NANOBOT_PILOT_LIMIT_ACL": "1" if limit_acl else "0"},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            check=True, timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeOwnershipError("The copied TypeScript profile needs a private owner-only Windows ACL") from exc
