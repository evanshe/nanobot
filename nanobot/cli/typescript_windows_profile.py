"""Apply and verify Windows ACLs for copied TypeScript profile secrets."""

from __future__ import annotations

import json
import os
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
