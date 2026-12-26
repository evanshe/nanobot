"""Real local-resource state with synthetic paths; no host SSH configuration."""

import json
import socket
import subprocess
import sys

import pytest

from nanobot.webui.scoped_remote_instances import ResourceScopeError, ScopedRemoteInstances

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="Explicit isolated Linux pilot resources")


async def test_owned_remote_configuration_persists_without_importing_source(tmp_path):
    root = tmp_path / "private"
    source = tmp_path / "source"
    source.mkdir()
    canary = source / "config"
    canary.write_text("SYNTHETIC_SOURCE_CREDENTIAL")
    owner = ScopedRemoteInstances(root, "synthetic-local-gateway")
    try:
        assert (await owner.call("snapshot", {}))["profiles"] == []
        saved = await owner.call("save", {"profile": {"name": "Synthetic loopback", "host": "synthetic@127.0.0.1", "port": 22222}})
        identifier = saved["id"]
        profile = saved["profiles"][0]
        assert profile["ssh_config"] == str(root / ".ssh/config")
        actual = subprocess.run(["/usr/bin/ssh", "-G", "-F", profile["ssh_config"], "synthetic@127.0.0.1"], capture_output=True, text=True, check=True, env={"HOME": str(root), "PATH": "/usr/bin:/bin"}).stdout
        assert "identityfile none\n" in actual
        assert "identityfile ~/.ssh/" not in actual
        assert "identityagent none\n" in actual
        assert f"userknownhostsfile {root}/.ssh/known_hosts\n" in actual
        assert "globalknownhostsfile none\n" in actual
        renamed = await owner.call("rename", {"id": identifier, "name": "Renamed synthetic"})
        assert renamed["profiles"][0]["name"] == "Renamed synthetic"
        assert not (await owner.call("discover", {}))["hosts"]
        with pytest.raises(ResourceScopeError, match="local_resource_path_denied"):
            await owner.call("save", {"profile": {"name": "Forbidden", "host": "synthetic@127.0.0.1", "identity_file": str(canary)}})
        assert canary.read_text() == "SYNTHETIC_SOURCE_CREDENTIAL"
    finally:
        await owner.close()
    restarted = ScopedRemoteInstances(root, "synthetic-local-gateway")
    try:
        assert (await restarted.call("snapshot", {}))["profiles"][0]["name"] == "Renamed synthetic"
        await restarted.call("remove", {"id": identifier})
        assert json.loads((root / "remote-instances.json").read_text()) == {}
    finally:
        await restarted.close()


@pytest.mark.parametrize("line", ["Include ~/.ssh/config", "IdentityFile %d/.ssh/id_ed25519", "Include relative", "ProxyJump synthetic@127.0.0.1", "Match exec synthetic", "IdentityFile /outside/synthetic"])
async def test_ssh_config_cannot_borrow_account_paths_or_command_hooks(tmp_path, line):
    root = tmp_path / "private"
    owner = ScopedRemoteInstances(root, "synthetic-local-gateway")
    path = root / ".ssh/selected"
    path.write_text(line + "\n")
    try:
        with pytest.raises(ResourceScopeError):
            await owner.call("discover", {"ssh_config": str(path)})
    finally:
        await owner.close()


async def test_owned_include_and_private_mux_socket_only(tmp_path):
    root = tmp_path / "private"
    owner = ScopedRemoteInstances(root, "synthetic-local-gateway")
    included = root / ".ssh/included"
    included.write_text("Host synthetic\n  HostName 127.0.0.1\n  User synthetic\n")
    selected = root / ".ssh/selected"
    selected.write_text(f"Include {included}\n")
    control = root / ".tmp/nb-ssh-synthetic/s"
    control.parent.mkdir(parents=True)
    sock = socket.socket(socket.AF_UNIX)
    sock.bind(str(control))
    try:
        result = await owner.call("discover", {"ssh_config": str(selected)})
        assert "synthetic" in str(result)
        control.unlink()
        included.unlink()
        included.symlink_to(selected)
        with pytest.raises(ResourceScopeError, match="alias_denied"):
            await owner.call("snapshot", {})
    finally:
        sock.close()
        await owner.close()


async def test_actual_unprivileged_localhost_ssh_uses_only_synthetic_identity_and_config(tmp_path):
    import os
    import shutil

    from nanobot.webui.remote_ssh import RemoteError, RemoteProfile, probe
    from tests.webui.scoped_ssh_fixture import local_ssh_fixture

    assert os.getuid() != 0, "This acceptance must run without root privileges"
    with local_ssh_fixture() as (server, port):
        root = tmp_path / "private"
        owner = ScopedRemoteInstances(root, "synthetic-local-gateway")
        identity = root / ".ssh/synthetic_identity"
        shutil.copyfile(server / "identity", identity)
        identity.chmod(0o600)
        config = server / "synthetic-config.json"
        config.write_text(json.dumps({"channels": {"websocket": {"enabled": True, "port": 23456, "tokenIssueSecret": "SYNTHETIC_PRIVATE_LOOPBACK_ONLY"}}}))
        profile = {"name": "Synthetic localhost", "host": "synthetic@127.0.0.1", "port": port, "identity_file": str(identity), "config_path": str(config)}
        try:
            saved = await owner.call("save", {"profile": profile})
            identifier = saved["id"]
            with pytest.raises(RemoteError, match="host_key_unknown"):
                await owner.call("connect", {"id": identifier})
            challenge = await owner.call("fingerprint", {"id": identifier})
            assert challenge["fingerprint"].startswith("SHA256:")
            await owner.call("trust", {"id": identifier, "challenge": challenge["challenge"]})
            scoped_profile = RemoteProfile.model_validate({key: value for key, value in saved["profiles"][0].items() if key in RemoteProfile.model_fields})
            result = await probe(scoped_profile, owner.manager._known_hosts(identifier))
            assert result["port"] == 23456
            assert result["secret"] == "SYNTHETIC_PRIVATE_LOOPBACK_ONLY"
            assert result["config_path"] == str(config)
            assert (await owner.call("snapshot", {}))["profiles"][0]["host"] == "synthetic@127.0.0.1"
        finally:
            await owner.close()
