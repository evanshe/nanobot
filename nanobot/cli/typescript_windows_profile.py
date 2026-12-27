"""Apply and verify Windows ACLs for copied TypeScript profile secrets."""

from __future__ import annotations

import os
import stat
from collections.abc import Sequence
from importlib import import_module
from pathlib import Path

from nanobot.config.runtime_owner import RuntimeOwnershipError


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
    ntsecuritycon = import_module("ntsecuritycon")
    pywintypes = import_module("pywintypes")
    win32api = import_module("win32api")
    security = import_module("win32security")

    refusal = "The copied TypeScript profile needs a private owner-only Windows ACL"
    try:
        token = security.OpenProcessToken(win32api.GetCurrentProcess(), ntsecuritycon.TOKEN_QUERY)
        try:
            owner, _attributes = security.GetTokenInformation(token, security.TokenUser)
        finally:
            token.Close()
        owner_sid = security.ConvertSidToStringSid(owner)
        trusted = {owner_sid, "S-1-5-18", "S-1-5-32-544"}  # SYSTEM and local Administrators
        information = security.OWNER_SECURITY_INFORMATION | security.DACL_SECURITY_INFORMATION
        for path in paths:
            require_windows_local_storage(path)
            if limit_acl:
                dacl = security.ACL()
                inheritance = security.OBJECT_INHERIT_ACE | security.CONTAINER_INHERIT_ACE if path.is_dir() else 0
                dacl.AddAccessAllowedAceEx(security.ACL_REVISION, inheritance, ntsecuritycon.FILE_ALL_ACCESS, owner)
                security.SetNamedSecurityInfo(
                    str(path), security.SE_FILE_OBJECT, information | security.PROTECTED_DACL_SECURITY_INFORMATION,
                    owner, None, dacl, None,
                )
            descriptor = security.GetNamedSecurityInfo(str(path), security.SE_FILE_OBJECT, information)
            if security.ConvertSidToStringSid(descriptor.GetSecurityDescriptorOwner()) != owner_sid:
                raise RuntimeOwnershipError(refusal)
            dacl = descriptor.GetSecurityDescriptorDacl()
            if dacl is None:  # A null DACL grants access to everyone.
                raise RuntimeOwnershipError(refusal)
            for index in range(dacl.GetAceCount()):
                header, _mask, sid = dacl.GetAce(index)[:3]
                if header[0] == security.ACCESS_DENIED_ACE_TYPE:
                    continue
                if header[0] != security.ACCESS_ALLOWED_ACE_TYPE or security.ConvertSidToStringSid(sid) not in trusted:
                    raise RuntimeOwnershipError(refusal)
    except (OSError, pywintypes.error) as exc:
        raise RuntimeOwnershipError(refusal) from exc
