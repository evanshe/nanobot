"""Exercise an installed TypeScript wheel using only a disposable pilot and loopback model."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import http.client
import json
import os
import plistlib
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from contextlib import closing, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import import_module
from pathlib import Path
from threading import Thread
from typing import Any
from unittest.mock import patch
from uuid import uuid4

from websockets.sync.client import connect

import nanobot
from nanobot.cli.typescript_windows_profile import check_windows_pilot_acl
from nanobot.config.runtime_owner import RuntimeOwnershipError
from nanobot.data_access import data_access
from nanobot.installation_lock import (
    InstallationBusyError,
    file_access,
    installation_access,
    installation_state_dir,
    pending_update_path,
)
from nanobot.process_runtime import process_is_running
from nanobot.release_feed import ReleaseTarget
from nanobot.releases import ReleaseArtifact
from nanobot.update_backup import BackupSource
from nanobot.update_jobs import _worker_archive  # pyright: ignore[reportPrivateUsage]
from nanobot.update_plan import InstallationSnapshot, UpdatePlan
from nanobot.update_profiles import ProfileReceipt, inspect_profiles, verify_restarted_profile
from nanobot.update_restart import run_restarts
from nanobot.update_stop import stop_reviewed_gateways
from nanobot.update_worker import (
    EnvironmentSnapshot,
    JobStatus,
    Phase,
    StagedWheel,
    WorkerSpec,
    write_record,
)


def request(port: int, route: str, secret: str | None = None, *, status: int = 200) -> bytes:
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=2)) as client:
        client.request("GET", route, headers={"Authorization": f"Bearer {secret}"} if secret else {})
        response = client.getresponse()
        if response.status != status:
            raise OSError(f"Installed gateway returned HTTP {response.status}")
        return response.read()


def wait_for(predicate: Callable[[], Any], *, timeout: float = 45) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with suppress(OSError, http.client.HTTPException):
            if result := predicate():
                return result
        time.sleep(0.05)
    raise TimeoutError("Installed TypeScript gateway did not settle")


def cli(directory: Path, *args: str) -> str:
    command = subprocess.run([sys.executable, "-IB", "-m", *args], cwd=directory,
                             capture_output=True, text=True, timeout=50)
    if command.returncode:
        raise ValueError(f"Installed CLI returned {command.returncode}: {command.stderr[-3000:]}")
    return command.stdout


def job_for(wheel: Path, previous: ProfileReceipt) -> tuple[Path, WorkerSpec]:
    """Prepare the real stop mailbox and a same-version protected restart fixture."""
    identifier = str(uuid4())
    directory = installation_state_dir() / "jobs" / identifier
    wheels = directory / "wheels"
    wheels.mkdir(parents=True)
    shutil.copyfile(wheel, wheels / wheel.name)
    with wheel.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    artifact = ReleaseArtifact(filename=wheel.name, size=wheel.stat().st_size, sha256=checksum)
    snapshot = InstallationSnapshot(
        environment=str(Path(sys.prefix).resolve()), python=sys.executable,
        installed_version=nanobot.__version__, running_version=nanobot.__version__,
        package_path=nanobot.__file__, running_package=nanobot.__file__, owner="venv", records={},
    )
    now = int(time.time())
    plan = UpdatePlan(
        id=identifier, installation=snapshot, channel="stable", profiles=inspect_profiles(sys.prefix),
        stop_profiles=[previous.id], restart_profiles=[previous.id], extras=[],
        created_at=now, expires_at=now + 900,
        target=ReleaseTarget(version=nanobot.__version__, source="pypi",
                             url=f"https://files.pythonhosted.org/packages/{wheel.name}", artifact=artifact),
    )
    write_record(directory / "plan.json", plan.model_dump(mode="json"))
    spec = WorkerSpec(
        identifier, hashlib.sha256((directory / "plan.json").read_bytes()).hexdigest(),
        _worker_archive(directory / "worker.pyz"),
        EnvironmentSnapshot(snapshot.environment, sys.executable, sys.executable,
                            "0" * 64, {}, {}, nanobot.__version__, {}),
        nanobot.__version__, (StagedWheel(wheel.name, "nanobot-ai", nanobot.__version__, artifact.size, checksum),),
        tuple(BackupSource(str(path)) for path in previous.data_paths), (previous.id,),
    )
    spec.save(directory)
    JobStatus(identifier, Phase.READY, 0, False, "Fixture staged an exact wheel", now).save(directory)
    return directory, spec


def stream_with_contention(
    port: int, web_port: int, token_secret: str, database: Path, *, prepared_job: Path,
) -> tuple[float, float, float]:
    bootstrap = json.loads(request(web_port, "/webui/bootstrap", token_secret))
    with connect(f"ws://127.0.0.1:{web_port}/ws?token={bootstrap['token']}", open_timeout=5) as peer:
        assert json.loads(peer.recv(timeout=5))["event"] == "ready"
        with closing(sqlite3.connect(database, timeout=1)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            start = time.monotonic()
            peer.send(json.dumps({
                "type": "message", "chat_id": "local-fixture", "turn_id": "packaged-stream",
                "content": "Stream a fixture reply.", "webui": True,
            }))
            time.sleep(0.2)
            health_started = time.monotonic()
            assert json.loads(request(port, "/health"))["ready"]
            health_latency = time.monotonic() - health_started
            try:
                asyncio.run(stop_reviewed_gateways(prepared_job, timeout=8))
            except ValueError as error:
                if "busy or refused shutdown" not in str(error):
                    raise
            else:
                raise AssertionError("TypeScript accepted an update while the session write was contended")
            assert json.loads(request(port, "/health"))["maintenance"] is False
            writer.rollback()
            held = time.monotonic() - start
        messages: list[dict[str, object]] = []
        first_text = None
        for _ in range(50):
            message = json.loads(peer.recv(timeout=10))
            messages.append(message)
            if first_text is None and "Synthetic" in json.dumps(message):
                first_text = time.monotonic() - start
            if message.get("event") == "turn_end":
                break
        assert messages[-1].get("event") == "turn_end"
        assert first_text is not None and "packaged reply" in str(messages)
    return held, health_latency, first_text


def verify_supervisor_exit(
    root: Path, profile: Path, previous: ProfileReceipt, port: int, selectors: tuple[str, ...],
) -> None:
    child = next(json.loads(line)["pid"] for line in reversed(Path(previous.log_path).read_text("utf-8").splitlines())
                 if line.startswith('{"ready":true'))
    assert child != previous.pid and process_is_running(child)
    instance_lock = profile / "run/gateway.typescript-owner.lock"
    if os.name == "nt":
        try:
            with file_access(instance_lock, exclusive=True):
                raise AssertionError("The Windows runtime did not retain its independent instance lock")
        except BlockingIOError:
            pass
        os.kill(previous.pid, signal.SIGTERM)
    else:
        os.kill(child, signal.SIGSTOP)
        try:
            os.kill(previous.pid, signal.SIGKILL)
            wait_for(lambda: not process_is_running(previous.pid))
            try:
                with data_access(previous.data_paths, updating=True):
                    raise AssertionError("Killing the supervisor released live runtime stores")
            except InstallationBusyError:
                pass
            contender = subprocess.run(
                [sys.executable, "-I", "-m", "nanobot", "gateway", "--runtime", "typescript",
                 "--foreground", "--port", str(port), *selectors], cwd=root,
                capture_output=True, timeout=12, check=False,
            )
            assert contender.returncode, "A second gateway entered a live instance after supervisor death"
        finally:
            with suppress(ProcessLookupError):
                os.kill(child, signal.SIGCONT)
    wait_for(lambda: not process_is_running(previous.pid) and not process_is_running(child))
    cli(root, "nanobot", "gateway", "--runtime", "typescript", "--background", "--port", str(port), *selectors)
    wait_for(lambda: json.loads(request(port, "/health")).get("ready"))


def share_windows_fixture(path: Path) -> None:
    ntsecuritycon = import_module("ntsecuritycon")
    security = import_module("win32security")
    information = security.DACL_SECURITY_INFORMATION
    descriptor = security.GetNamedSecurityInfo(str(path), security.SE_FILE_OBJECT, security.OWNER_SECURITY_INFORMATION)
    dacl = security.ACL()
    dacl.AddAccessAllowedAce(security.ACL_REVISION, ntsecuritycon.FILE_ALL_ACCESS, descriptor.GetSecurityDescriptorOwner())
    everyone = security.ConvertStringSidToSid("S-1-1-0")
    dacl.AddAccessAllowedAce(security.ACL_REVISION, ntsecuritycon.FILE_GENERIC_READ, everyone)
    security.SetNamedSecurityInfo(str(path), security.SE_FILE_OBJECT,
                                  information | security.PROTECTED_DACL_SECURITY_INFORMATION, None, None, dacl, None)


def verify_windows_acl(root: Path) -> bool:
    if os.name != "nt":
        return False
    inherited = root / "inherited résumé.txt"
    inherited.write_text("Synthetic ACL fixture", encoding="utf-8")
    check_windows_pilot_acl((root, inherited))
    share_windows_fixture(inherited)
    try:
        check_windows_pilot_acl((inherited,))
    except RuntimeOwnershipError:
        check_windows_pilot_acl((inherited,), limit_acl=True)
        return True
    raise AssertionError("An installed TypeScript profile accepted public access on Windows")


def probe(wheel: Path) -> dict[str, object]:
    retained = {key: value for key, value in os.environ.items() if key.upper() in {
        "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "PROCESSOR_IDENTIFIER",
    }}
    with tempfile.TemporaryDirectory(prefix="nanobot native TypeScript ") as temporary:
        root = Path(temporary).resolve()
        check_windows_pilot_acl((root,), limit_acl=True)
        home = root / "account"
        home.mkdir(mode=0o700)
        os.environ.clear()
        os.environ.update(retained, HOME=str(home), USERPROFILE=str(home), PATH="", LANG="C.UTF-8", COLUMNS="4096")
        assert not any(shutil.which(name) for name in ("node", "bun", "git", "npm"))
        windows_acl_verified = verify_windows_acl(root)
        source = {name: root / name for name in ("source-config", "source-state", "source-workspace")}
        for directory in source.values():
            directory.mkdir(mode=0o700)
        (source["source-config"] / "config.json").write_text('{"tools":{"exec":{"enable":false}}}', encoding="utf-8")
        calls: list[object] = []

        class Provider(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                raw = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert self.path == "/v1/chat/completions"
                calls.append(raw)
                if not raw.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"choices":[{"message":{"role":"assistant","content":"Synthetic reply"},"finish_reason":"stop"}]}')
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                for text in ("Synthetic ", "packaged reply"):
                    frame = json.dumps({"choices": [{"delta": {"content": text}, "finish_reason": None}]})
                    self.wfile.write(("data: " + frame + "\n\n").encode())
                    self.wfile.flush()
                self.wfile.write(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')

            def log_message(self, format: str, *args: object) -> None:
                pass

        provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        Thread(target=provider.serve_forever, daemon=True).start()
        services = root / "services.json"
        services.write_text(json.dumps({
            "providers": [{"providerBase": f"http://127.0.0.1:{provider.server_port}/v1", "apiKey": "SYNTHETIC"}],
            "httpOrigins": [],
        }), encoding="utf-8")
        services.chmod(0o600)
        pilot = root / "pilot"
        attachment = source["source-workspace"] / "归档附件.txt"
        attachment.write_text("私有合成附件", encoding="utf-8")
        legacy = source["source-state"] / "legacy-fixture.sqlite3"
        with closing(sqlite3.connect(legacy)) as owner:
            assert owner.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
            owner.execute("PRAGMA wal_autocheckpoint=0")
            owner.execute("CREATE TABLE archived (attachment TEXT)")
            owner.execute("INSERT INTO archived VALUES (?)", (json.dumps({"attachment": str(attachment)}),))
            owner.commit()
            assert legacy.with_name(legacy.name + "-wal").stat().st_size > 0
            cli(root, "nanobot.cli.typescript_pilot_profile", *(
                piece for name, path in source.items() for piece in ("--" + name, str(path))
            ), "--destination", str(pilot), "--services", str(services), "--model", "fixture",
                "--provenance", "synthetic-fixture", "--source-stopped")
            assert json.loads(owner.execute("SELECT attachment FROM archived").fetchone()[0])["attachment"] == str(attachment)
        with closing(sqlite3.connect(pilot / "state" / legacy.name)) as copied:
            copied_path = Path(json.loads(copied.execute("SELECT attachment FROM archived").fetchone()[0])["attachment"])
            assert copied_path == pilot / "workspace" / attachment.name
            assert copied_path.read_text(encoding="utf-8") == "私有合成附件"
        selectors = ("--pilot-profile", str(pilot / "pilot.json"))
        with closing(socket.socket()) as port_socket:
            port_socket.bind(("127.0.0.1", 0))
            port = int(port_socket.getsockname()[1])
        start = time.monotonic()
        try:
            cli(root, "nanobot", "gateway", "--runtime", "typescript", "--background", "--port", str(port), *selectors)
            wait_for(lambda: json.loads(request(port, "/health")).get("ready"))
            cold = time.monotonic() - start
            status = cli(root, "nanobot", "gateway", "status", *selectors)
            assert "Running: yes" in status and "Launch Mode: background" in status
            service = None
            service_command: list[str] | None = None
            if sys.platform in {"linux", "darwin"}:
                service = "systemd" if sys.platform == "linux" else "launchd"
                generated = cli(root, "nanobot", "gateway", "install-service", *selectors,
                                "--port", str(port), "--manager", service, "--dry-run")
                assert "--runtime" in generated and "typescript" in generated and "--pilot-profile" in generated
                if service == "systemd":
                    assignment = next(line for line in generated.splitlines() if line.startswith("ExecStart="))
                    service_command = shlex.split(assignment.removeprefix("ExecStart="))
                else:
                    xml = generated[generated.index("<?xml"):generated.index("</plist>") + len("</plist>")]
                    service_command = plistlib.loads(xml.encode())["ProgramArguments"]
            config = json.loads((pilot / "config/config.json").read_text("utf-8"))
            web = config["channels"]["websocket"]
            html = request(web["port"], "/")
            assert b"<html" in html
            entrypoints = re.findall(rb'<script\b[^>]*\bsrc="(/assets/[^"]+\.js)"', html)
            assert entrypoints
            for entry in entrypoints:
                body = request(web["port"], entry.decode())
                assert body and b"<html" not in body[:128]
            browser = json.loads(request(web["port"], "/webui/bootstrap", web["tokenIssueSecret"]))
            assert json.loads(request(web["port"], "/api/remote-instances", browser["api_token"]))["profiles"] == []
            if windows_acl_verified:
                shared = pilot / "local-client" / "public résumé.txt"
                shared.write_text("Synthetic ACL fixture", encoding="utf-8")
                share_windows_fixture(shared)
                try:
                    denied = request(web["port"], "/api/remote-instances", browser["api_token"], status=403)
                    assert b"local_resource_scope_changed" in denied
                finally:
                    shared.unlink()
                assert json.loads(request(web["port"], "/api/remote-instances", browser["api_token"]))["profiles"] == []
            database = next((pilot / "state").glob("*/sessions.sqlite3"))
            previous = next(p.receipt for p in inspect_profiles(sys.prefix) if p.state == "running")
            log_path = Path(previous.log_path)
            startup = next(json.loads(line) for line in log_path.read_text("utf-8").splitlines()
                           if line.startswith('{"ready":true'))
            assert startup["pid"] != previous.pid and startup["rss_bytes"] > 0
            assert previous.launch and previous.launch.pilot_profile == str(pilot / "pilot.json")
            try:
                with data_access(previous.data_paths, updating=True):
                    raise AssertionError("The TypeScript process did not retain the profile lease")
            except InstallationBusyError:
                pass
            directory, spec = job_for(wheel, previous)
            held, health_latency, first_text = stream_with_contention(
                port, web["port"], web["tokenIssueSecret"], database, prepared_job=directory,
            )
            assert calls
            asyncio.run(stop_reviewed_gateways(directory))
            assert all(p.state == "stopped" for p in inspect_profiles(sys.prefix))
            # The release signing and package replacement gates are separate
            # acceptance scenarios. This fixture supplies their verified receipt.
            JobStatus(spec.plan_id, Phase.RESTARTING, 0, True, "Fixture verified the installed wheel", int(time.time())).save(directory)
            with data_access(previous.data_paths, updating=True, job_id=spec.plan_id) as lease:
                lease.reserve()
            pending_update_path().parent.mkdir(parents=True, exist_ok=True)
            write_record(pending_update_path(), {"schema_version": 2, "job_id": spec.plan_id, "version": spec.version})
            def check_parked(path: Path, payload: object) -> None:
                if path.name == "activation.json":
                    connection = http.client.HTTPConnection("127.0.0.1", web["port"], timeout=3)
                    try:
                        connection.request("GET", "/")
                        response = connection.getresponse()
                        assert response.status == 503
                        response.read()
                    finally:
                        connection.close()
                write_record(path, payload)

            with (installation_access(allow_incomplete=True),
                  patch("nanobot.update_restart.write_record", side_effect=check_parked)):
                run_restarts(directory)
            current = verify_restarted_profile(previous, version=nanobot.__version__, job_id=spec.plan_id, maintenance=False)
            assert current.run_id != previous.run_id and current.launch == previous.launch
            with closing(sqlite3.connect(database)) as reader:
                count = reader.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
            assert count >= 2 and JobStatus.read(directory).phase == Phase.SUCCEEDED
            verify_supervisor_exit(root, pilot, current, port, selectors)
            if service_command is not None:
                cli(root, "nanobot", "gateway", "stop", *selectors)
                with (root / "generated-service.log").open("w", encoding="utf-8") as log:
                    foreground = subprocess.Popen(service_command, cwd=pilot, stdout=log, stderr=log)
                    try:
                        wait_for(lambda: json.loads(request(port, "/health")).get("ready"))
                        assert "Launch Mode: foreground" in cli(root, "nanobot", "gateway", "status", *selectors)
                        cli(root, "nanobot", "gateway", "stop", *selectors)
                        assert foreground.wait(timeout=20) == 0
                    finally:
                        if foreground.poll() is None:
                            foreground.kill()
                            foreground.wait(timeout=10)
            return {
                "target": sys.platform, "python_version": sys.version.split()[0],
                "wheel": wheel.name, "wheel_sha256": job_for_digest(wheel),
                "cold_start_seconds": round(cold, 4), "stream_first_text_seconds": round(first_text, 4),
                "sqlite_lock_seconds": round(held, 4), "health_while_contended_seconds": round(health_latency, 4),
                "service_command": service, "busy_update_refused": True, "cooperative_stop": True, "protected_restart": True,
                "cold_node_rss_bytes": startup["rss_bytes"],
                "preserved_session_rows": count, "copied_legacy_wal_attachment": True, "frontend_tools_on_path": False,
                "served_module_entrypoints": len(entrypoints), "parked_http_admission_refused": True,
                "supervisor_exit_recovery": True,
                "windows_acl_verified": windows_acl_verified,
                "private_local_resource_verified": True,
            }
        except (AssertionError, OSError, ValueError, subprocess.SubprocessError):
            runtime_log = pilot / "logs/gateway.log"
            if runtime_log.is_file():
                with runtime_log.open("rb") as stream:
                    stream.seek(max(0, runtime_log.stat().st_size - 16_384))
                    errors = [
                        line for line in stream.read().decode("utf-8", "replace").splitlines()
                        if re.match(r"^(?:Error|TypeError|RangeError|GatewayIsolationError|GatewayReadError): ", line)
                    ]
                for line in errors[-4:]:
                    print("Disposable TypeScript runtime: " + line[:300], file=sys.stderr)
            raise
        finally:
            with suppress(ValueError):
                cli(root, "nanobot", "gateway", "stop", *selectors)
            provider.shutdown()
            provider.server_close()


def job_for_digest(wheel: Path) -> str:
    with wheel.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    if not sys.flags.isolated or sys.prefix == sys.base_prefix:
        raise ValueError("Run this probe with the disposable installed venv's python -I")
    outcome = probe(args.wheel.resolve(strict=True))
    with args.report.open("x", encoding="utf-8") as stream:
        json.dump(outcome, stream, indent=2)
        stream.write("\n")
    print(json.dumps(outcome))


if __name__ == "__main__":
    main()
