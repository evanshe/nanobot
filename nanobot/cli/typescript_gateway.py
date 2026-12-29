"""Supervise the packaged TypeScript gateway for one explicitly copied profile."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import signal
import socket
import stat
import subprocess
import sys
from collections.abc import AsyncGenerator, Mapping
from contextlib import AsyncExitStack, asynccontextmanager, nullcontext, suppress
from dataclasses import asdict, dataclass
from importlib.metadata import distribution
from pathlib import Path
from typing import TYPE_CHECKING, cast

from nanobot.cli.typescript_package import TypeScriptPackage, sha256_file
from nanobot.cli.typescript_windows_profile import (
    check_windows_pilot_acl,
    require_windows_local_storage,
)
from nanobot.config.home import get_selected_home_path
from nanobot.config.runtime_owner import (
    RuntimeOwnershipError,
    require_typescript_tool_compatibility,
)
from nanobot.data_access import DataLease, data_access, typescript_profile_data_paths
from nanobot.gateway.runtime import (
    GatewayInstance,
    GatewayRuntime,
    GatewayRuntimePaths,
    GatewayStartOptions,
)
from nanobot.installation_lock import FileLease, file_access, installation_access
from nanobot.runtime_admission import RuntimeBusyError

if TYPE_CHECKING:
    from nanobot.execution._windows_job import WindowsJob
    from nanobot.update_profiles import ProfileReceipt
    from nanobot.update_restart import RuntimeStartup


def _private(path: Path, *, directory: bool = False) -> os.stat_result:
    info = path.lstat()
    regular = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    uid = getattr(os, "getuid", None)
    if not regular or path.resolve() != path or uid is not None and (info.st_uid != uid() or info.st_mode & 0o077):
        raise RuntimeOwnershipError("The selected TypeScript pilot must use private canonical paths")
    return info


def _metadata(path: Path) -> Mapping[str, object]:
    if _private(path).st_size > 2 * 1024 * 1024:
        raise RuntimeOwnershipError("The selected TypeScript pilot metadata is too large")
    data: object = json.loads(path.read_bytes())
    if not isinstance(data, dict):
        raise RuntimeOwnershipError("The selected TypeScript pilot metadata is invalid")
    return cast(dict[str, object], data)


@dataclass(frozen=True)
class TypeScriptProfile:
    path: Path
    shared_home: Path | None = None

    @classmethod
    def open(cls, path: Path) -> TypeScriptProfile:
        if path.name != "pilot.json" or not path.is_absolute():
            raise RuntimeOwnershipError("Select an explicit canonical TypeScript pilot.json")
        require_windows_local_storage(path)
        _private(path.parent, directory=True)
        check_windows_pilot_acl((path.parent, path))
        raw = _metadata(path)
        if raw.get("provenance") == "shared-cutover":
            return cls._open_shared(path, raw)
        dirs = tuple(path.parent / leaf for leaf in ("config", "state", "workspace"))
        marker_path = path.parent / "config/.typescript-pilot.json"
        check_windows_pilot_acl((*dirs, marker_path, path.parent / "config/config.json"))
        if raw.get("schema_version") != 1 or raw.get("runtime") != "typescript":
            raise RuntimeOwnershipError("The selected configuration is not a copied TypeScript pilot")
        for directory in dirs:
            _private(directory, directory=True)
        marker = _metadata(marker_path)
        if marker.get("runtime") != "typescript" or marker.get("manifest") != str(path):
            raise RuntimeOwnershipError("The copied TypeScript profile marker does not match this pilot")
        return cls(path)

    @classmethod
    def _open_shared(cls, path: Path, raw: Mapping[str, object]) -> TypeScriptProfile:
        if sys.platform != "linux" or raw.get("schema_version") != 1 or raw.get("runtime") != "typescript":
            raise RuntimeOwnershipError("Shared TypeScript profiles require the Linux cutover runtime")
        home_value = raw.get("home")
        if not isinstance(home_value, str) or not Path(home_value).is_absolute():
            raise RuntimeOwnershipError("Shared TypeScript profile has no canonical home")
        home = Path(home_value)
        config, workspace = home / "config", home / "workspace"
        account = Path.home().resolve()
        control = account / ".nanobot/updates/runtime-cutover/profiles"
        if (raw.get("account") != str(account) or not str(home).isascii() or not str(path).isascii()
                or path.parent.parent != control or path.is_relative_to(home)
                or raw.get("target") != {"configRoot": str(config), "stateRoot": str(config / "sessions"),
                                         "workspaceRoot": str(workspace)}):
            raise RuntimeOwnershipError("Shared TypeScript stores do not match the cutover profile")
        for directory in (home, config, config / "sessions", workspace):
            _private(directory, directory=True)
        _private(config / "config.json")
        return cls(path, home)

    @property
    def data_paths(self) -> tuple[Path, ...]:
        if self.shared_home is not None:
            return (self.path, self.shared_home)
        return typescript_profile_data_paths(self.path)

    @property
    def instance(self) -> GatewayInstance:
        home = self.shared_home or self.path.parent
        return GatewayInstance(
            home=self.shared_home or get_selected_home_path(), config_path=home / "config/config.json",
            workspace=str(home / "workspace"),
            paths=GatewayRuntimePaths.for_instance(data_dir=self.path.parent),
        )

    def options(self, port: int | None, *, verbose: bool = False) -> GatewayStartOptions:
        if port is None:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                selected_port = int(probe.getsockname()[1])
        else:
            selected_port = port
        if not 1 <= selected_port <= 65535:
            raise RuntimeOwnershipError("The gateway health port must be between 1 and 65535")
        home = self.shared_home or get_selected_home_path()
        return GatewayStartOptions(
            home=str(home) if home is not None else None, port=selected_port,
            verbose=verbose, runtime="typescript", pilot_profile=str(self.path),
        )

    def check_python_tools(self) -> None:
        if self.shared_home is not None:
            require_typescript_tool_compatibility(self.instance.config_path)
            return
        source = _metadata(self.path).get("source")
        config_root = cast(dict[str, object], source).get("configRoot") if isinstance(source, dict) else None
        if not isinstance(config_root, str) or not Path(config_root).is_absolute():
            raise RuntimeOwnershipError("The TypeScript pilot has no original configuration identity")
        require_typescript_tool_compatibility(Path(config_root) / "config.json")


def _wheel_asset_hashes() -> dict[str, str]:
    files = distribution("nanobot-ai").files or ()
    prefix = "nanobot/web/dist/"
    assets: dict[str, str] = {}
    for entry in files:
        name = entry.as_posix()
        if not name.startswith(prefix):
            continue
        digest = entry.hash
        if digest is None or digest.mode != "sha256":
            raise RuntimeOwnershipError("The installed WebUI is missing its wheel checksum")
        encoded = digest.value
        assets[name.removeprefix(prefix)] = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).hex()
    if "index.html" not in assets:
        raise RuntimeOwnershipError("The TypeScript wheel is missing the packaged WebUI")
    return assets


def _environment(profile: Path) -> dict[str, str]:
    env = {key: value for key, value in os.environ.items() if key.upper() in {
        "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "PROCESSOR_IDENTIFIER",
    }}
    system = env.get("SYSTEMROOT", env.get("SystemRoot", env.get("WINDIR", "")))
    env.update(
        HOME=str(profile.parent), USERPROFILE=str(profile.parent),
        PATH=str(Path(system) / "System32") if os.name == "nt" else "/usr/bin:/bin",
        LANG="C.UTF-8", PYTHONDONTWRITEBYTECODE="1",
    )
    return env


def _observation(bundle: TypeScriptPackage) -> object:
    from nanobot.cli.typescript_installation import inspect_typescript_installation

    catalog = json.loads((bundle.runtime / "src/gateway/feature-catalog.json").read_bytes())
    return inspect_typescript_installation({row["row"]["name"]: row["dependencies"] for row in catalog})


def _wheel_launch(bundle: TypeScriptPackage, *, health: ProfileReceipt | None = None, protected: bool = False) -> dict[str, object]:
    python = Path(sys.executable).absolute()
    result: dict[str, object] = {
        "kind": "wheel", "python": str(python), "python_sha256": sha256_file(python),
        "assets": _wheel_asset_hashes(), "observation": _observation(bundle),
    }
    if health is not None:
        result.update(health=asdict(health.health_identity), operator_port=health.port, protected=protected)
    return result


def queue_packaged_trigger(profile: TypeScriptProfile, trigger_id: str, content: str) -> None:
    if profile.shared_home is not None:
        raise RuntimeOwnershipError("Local triggers are unavailable in a shared TypeScript profile")
    profile.check_python_tools()
    with installation_access(), data_access(typescript_profile_data_paths(profile.path), runtime="typescript"):
        bundle = TypeScriptPackage.installed()
        executable = bundle.materialize_node(profile.path.parent / "run/typescript-bin")
        launch = _wheel_launch(bundle)
        message = {**launch, "trigger": trigger_id, "content": content}
        process = subprocess.run(
            [executable, "--disable-warning=ExperimentalWarning", bundle.runtime / "src/gateway/pilot-trigger.ts", profile.path],
            input=json.dumps(message, ensure_ascii=False).encode(), cwd=profile.path.parent,
            env=_environment(profile.path), check=False, timeout=30,
        )
        if process.returncode:
            raise RuntimeOwnershipError("The trigger was not queued in the selected TypeScript profile")


class _GatewayControl:
    """Exchange lifecycle messages over the supervised child's private pipes."""

    def __init__(self, stdin: asyncio.StreamWriter, stdout: asyncio.StreamReader) -> None:
        self.stdin, self.stdout = stdin, stdout
        self._request = 0
        self._replies: dict[int, asyncio.Future[str]] = {}

    async def pump(self) -> None:
        while line := await self.stdout.readline():
            text = line.decode("utf-8", errors="replace")
            if text.startswith('{"maintenance_reply":'):
                raw: object = json.loads(text)
                if isinstance(raw, dict):
                    reply = cast(dict[str, object], raw)
                    sequence, status = reply.get("maintenance_reply"), reply.get("status")
                    pending = self._replies.get(sequence) if isinstance(sequence, int) else None
                    if pending is not None and not pending.done() and isinstance(status, str):
                        pending.set_result(status)
                continue
            sys.stdout.write(text)
            sys.stdout.flush()

    async def send(self, command: str) -> str:
        self._request += 1
        sequence = self._request
        pending: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        self._replies[sequence] = pending
        try:
            self.stdin.write(f"{command} {sequence}\n".encode())
            await self.stdin.drain()
            return await asyncio.wait_for(pending, timeout=4)
        finally:
            del self._replies[sequence]

    @asynccontextmanager
    async def maintenance(self, shutdown: asyncio.Event) -> AsyncGenerator[None]:
        release = True
        try:
            status = await self.send("pause")
            release = status != "busy"
            if status != "ready":
                raise RuntimeBusyError("The TypeScript runtime is busy")
            yield
        except (OSError, TimeoutError) as exc:
            raise RuntimeBusyError("The TypeScript runtime did not prepare for maintenance") from exc
        finally:
            if release and not shutdown.is_set():
                try:
                    if await self.send("resume") != "released":
                        shutdown.set()
                except (OSError, TimeoutError):
                    shutdown.set()


async def _supervise(
    profile: TypeScriptProfile, bundle: TypeScriptPackage, runtime: GatewayRuntime,
    receipt: ProfileReceipt, executable: Path, startup: RuntimeStartup | None,
    installation: FileLease, data: DataLease, owner: FileLease | None, owner_path: Path,
) -> int:
    message = _wheel_launch(bundle, health=receipt, protected=startup is not None)
    if profile.shared_home is not None:
        if data.runtime_claim is None:
            raise RuntimeOwnershipError("Shared runtime launch requires its OS ownership claim")
        message["sharedOwner"] = {"fd": data.runtime_claim.fileno(), "path": str(data.runtime_claim.path)}
    if os.name == "nt":
        message["windowsLocks"] = {
            "shared": [str(installation.path), *map(str, data.shared_lock_paths())],
            "owner": str(owner_path),
        }
    inherited_descriptors = () if owner is None else (installation.fileno(), owner.fileno(), *data.descriptors())
    job: WindowsJob | None = None
    if os.name == "nt":
        from nanobot.execution._windows_job import WindowsJob

        job = WindowsJob.create()
    process = None
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    handlers: list[signal.Signals] = []
    stopping: asyncio.Task[bool] | None = None
    requested: asyncio.Task[None] | None = None
    exited: asyncio.Task[int] | None = None
    activation: asyncio.Task[None] | None = None
    watch_stop: asyncio.Task[None] | None = None
    pump: asyncio.Task[None] | None = None
    shutdown_gate = AsyncExitStack()
    try:
        for sig in (signal.SIGINT, signal.SIGTERM):
            if os.name != "nt":
                loop.add_signal_handler(sig, shutdown.set)
                handlers.append(sig)
        process = await asyncio.create_subprocess_exec(
            str(executable), "--disable-warning=ExperimentalWarning",
            str(bundle.runtime / "src/gateway/pilot.ts"), str(profile.path),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            cwd=profile.path.parent, env=_environment(profile.path),
            creationflags=job.creation_flags if job is not None else 0,
            start_new_session=os.name != "nt",
            pass_fds=inherited_descriptors,
        )
        if job is not None:
            job.assign_and_resume(process.pid)
        stream, output = process.stdin, process.stdout
        assert stream is not None and output is not None
        control = _GatewayControl(stream, output)
        pump = asyncio.create_task(control.pump())
        stream.write((json.dumps(message) + "\n").encode())
        await stream.drain()
        runtime.publish_health_host("127.0.0.1")
        requested = asyncio.create_task(runtime.wait_for_shutdown_request(shutdown))
        stopping = asyncio.create_task(shutdown.wait())
        exited = asyncio.create_task(process.wait())
        if startup is not None:
            activation = asyncio.create_task(startup.wait_for_activation(receipt.health_identity))
            done, _ = await asyncio.wait((activation, stopping, exited), return_when=asyncio.FIRST_COMPLETED)
            if activation in done and not shutdown.is_set() and not exited.done():
                await activation
                stream.write(b"activate\n")
                await stream.drain()
        from nanobot.update_stop import watch_gateway_stop

        watch_stop = asyncio.create_task(watch_gateway_stop(
            receipt, lambda: control.maintenance(shutdown), shutdown, shutdown_gate,
        ))
        await asyncio.wait((stopping, exited), return_when=asyncio.FIRST_COMPLETED)
        if shutdown.is_set() and not exited.done():
            stream.close()
            await asyncio.wait_for(asyncio.shield(exited), timeout=15)
        return await exited
    finally:
        shutdown.set()
        for task in (activation, stopping, requested, watch_stop):
            if task is not None and not task.done():
                task.cancel()
        for task in (activation, stopping, requested, watch_stop):
            if task is not None:
                with suppress(asyncio.CancelledError, Exception):
                    await task
        if process is not None and process.returncode is None:
            if process.stdin is not None:
                process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), timeout=5)
            except TimeoutError:
                if job is not None:
                    job.terminate()
                else:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                await process.wait()
        if pump is not None:
            with suppress(asyncio.CancelledError, Exception):
                await asyncio.wait_for(pump, timeout=5)
        await shutdown_gate.aclose()
        if job is not None:
            job.close()
        for sig in handlers:
            loop.remove_signal_handler(sig)


def run_packaged_gateway(
    profile: TypeScriptProfile, options: GatewayStartOptions,
    *, startup: RuntimeStartup | None = None,
) -> int:
    from nanobot.update_profiles import record_gateway_profile

    profile.check_python_tools()
    instance = profile.instance
    runtime = GatewayRuntime(paths=instance.paths)
    with installation_access(allow_incomplete=startup is not None) as installation:
        if startup is not None:
            startup.validate_installation()
        bundle = TypeScriptPackage.installed()
        owner_path = runtime.paths.state_path.with_suffix(".typescript-owner.lock")
        # Windows range locks belong to the process, so the verified Node
        # worker takes these locks itself. The ordinary process claim still
        # serializes two concurrent supervisor starts.
        owner_scope = nullcontext() if os.name == "nt" else file_access(owner_path, exclusive=True)
        if os.name == "nt":
            with file_access(owner_path, exclusive=True):
                pass
        with (
            owner_scope as owner,
            data_access(profile.data_paths, grant=startup.grant if startup else None, runtime="typescript",
                        require_managed=profile.shared_home is not None) as data,
            runtime.foreground_instance(options),
            record_gateway_profile(
                instance, runtime, data_dir=instance.config_path.parent, workspace=Path(instance.workspace or ""),
                port=options.port, verbose=options.verbose, grant=startup.grant if startup else None,
                cooperative_stop=True, launch_options=options, copied_data_lease=data,
                shared_profile_home=profile.shared_home,
            ) as receipt,
        ):
            if startup is not None:
                startup.validate_profile(receipt)
            executable = bundle.materialize_node(profile.path.parent / "run/typescript-bin")
            return asyncio.run(_supervise(
                profile, bundle, runtime, receipt, executable, startup, installation, data, owner, owner_path,
            ))
