"""Installed Source SSH/profile/data-proxy owners, using an unprivileged local daemon."""
import asyncio
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

# Only fixture setup comes from the checkout. The executing product package and
# LocalClientAssets are resolved from the actual private wheel installation.
sys.path.append(str(Path(__file__).resolve().parents[3]))
from nanobot.webui.remote_ssh import RemoteError
from nanobot.webui.scoped_remote_instances import ScopedRemoteInstances
from tests.webui.scoped_ssh_fixture import local_ssh_fixture


async def main():
    args = json.loads(sys.stdin.readline())
    with local_ssh_fixture() as (server, port):
        root = Path(args["root"])
        root.mkdir(mode=0o700)
        (root / ".tmp").mkdir(mode=0o700)
        tempfile.tempdir = str(root / ".tmp")
        os.environ["TMPDIR"] = str(root / ".tmp")
        os.environ["HOME"] = str(root)
        owner = ScopedRemoteInstances(root, "synthetic-distinct-local-installation")
        identity = root / ".ssh/identity"
        shutil.copyfile(server / "identity", identity)
        identity.chmod(0o600)
        config = server / "remote-config.json"
        config.write_text(json.dumps({"channels": {"websocket": {"enabled": True, "port": args["port"], "tokenIssueSecret": args["secret"]}}}))
        try:
            saved = await owner.call("save", {"profile": {"name": "Installed synthetic remote", "host": "synthetic@127.0.0.1", "port": port, "identity_file": str(identity), "config_path": str(config)}})
            identifier = saved["id"]
            try:
                await owner.call("connect", {"id": identifier})
            except RemoteError as error:
                assert str(error) == "host_key_unknown"
            else:
                raise AssertionError("Untrusted synthetic host was admitted")
            challenge = await owner.call("fingerprint", {"id": identifier})
            await owner.call("trust", {"id": identifier, "challenge": challenge["challenge"]})
            connected = await owner.call("connect", {"id": identifier})
            url = urlsplit(connected["url"])
            secret = parse_qs(url.fragment.split("?", 1)[1])["bootstrapSecret"][0]
            print(json.dumps({"stage": "remote-ready", "url": f"{url.scheme}://{url.netloc}", "secret": secret}), flush=True)
            await asyncio.to_thread(sys.stdin.readline)
        finally:
            await owner.close()


asyncio.run(main())
