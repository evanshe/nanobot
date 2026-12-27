"""Private JSON-lines local-client resource owner; never composes an agent runtime."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import uuid
from pathlib import Path

# An installed entry uses its own package, even when the interpreter has an editable install.
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))


async def main() -> None:
    from nanobot.cli.typescript_windows_profile import check_windows_pilot_acl

    root = Path(sys.argv[1])
    check_windows_pilot_acl((root,))
    scratch = root / ".tmp"
    scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
    if scratch.is_symlink() or scratch.resolve() != scratch:
        raise ValueError("local_resource_alias_denied")
    check_windows_pilot_acl((scratch,))
    runtime_environment = {"HOME": str(root), "TMPDIR": str(scratch), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
    if os.name == "nt":
        runtime_environment.update({key: os.environ[key] for key in ("SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "PATH") if key in os.environ})
        runtime_environment.update(USERPROFILE=str(root), TMP=str(scratch), TEMP=str(scratch))
    os.environ.clear()
    os.environ.update(runtime_environment)
    tempfile.tempdir = str(scratch)
    # Owners resolve home and temporary storage only after the private environment is set.
    from pydantic import ValidationError

    from nanobot.webui.remote_ssh import RemoteError
    from nanobot.webui.scoped_remote_instances import ResourceScopeError, ScopedRemoteInstances

    owner = ScopedRemoteInstances(root, sys.argv[2])
    maximum_frame = 2 * 1024 * 1024

    def emit(value: object) -> None:
        sys.stdout.buffer.write((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8"))
        sys.stdout.buffer.flush()

    emit({"ready": True, "schema_version": 1})
    try:
        # A redirected Windows standard stream is a CRT pipe. Use its blocking
        # binary reader off the event loop instead of treating the FD as a HANDLE.
        while line := await asyncio.to_thread(sys.stdin.buffer.readline, maximum_frame + 1):
            if len(line) > maximum_frame:
                raise ValueError("local_resource_request_too_large")
            request = json.loads(line)
            identifier = request.get("id")
            try:
                if request.get("operation") == "close":
                    break
                if not isinstance(identifier, str) or not isinstance(request.get("payload"), dict):
                    raise RemoteError("invalid_request")
                if request.get("operation") == "bind_gateway":
                    identity = str(uuid.UUID(request["payload"]["gateway_id"]))
                    if owner.manager.connections:
                        raise ResourceScopeError("local_resource_identity_already_active")
                    owner.manager.local_gateway_id = identity
                    result = {"bound": True}
                else:
                    result = await owner.call(request["operation"], request["payload"])
                emit({"id": identifier, "ok": True, "result": result})
            except ResourceScopeError as error:
                emit({"id": identifier, "ok": False, "status": 403, "error": str(error)})
            except RemoteError as error:
                emit({"id": identifier, "ok": False, "status": 400, "error": str(error)})
            except (ValidationError, ValueError, TypeError, KeyError):
                emit({"id": identifier, "ok": False, "status": 400, "error": "invalid_profile"})
            except OSError:
                emit({"id": identifier, "ok": False, "status": 500, "error": "local_io_error"})
    finally:
        await owner.close()


if __name__ == "__main__":
    asyncio.run(main())
