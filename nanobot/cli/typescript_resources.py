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
    root = Path(sys.argv[1])
    scratch = root / ".tmp"
    scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
    if scratch.is_symlink() or scratch.resolve() != scratch:
        raise ValueError("local_resource_alias_denied")
    os.environ.clear()
    os.environ.update({"HOME": str(root), "TMPDIR": str(scratch), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    tempfile.tempdir = str(scratch)
    # Owners resolve home and temporary storage only after the private environment is set.
    from pydantic import ValidationError

    from nanobot.webui.remote_ssh import RemoteError
    from nanobot.webui.scoped_remote_instances import ResourceScopeError, ScopedRemoteInstances

    owner = ScopedRemoteInstances(root, sys.argv[2])
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=2 * 1024 * 1024)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)

    def emit(value: object) -> None:
        print(json.dumps(value, ensure_ascii=False), flush=True)

    emit({"ready": True, "schema_version": 1})
    try:
        while line := await reader.readline():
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
