"""Recoverable ownership transfer for a private, explicitly enrolled runtime profile."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

import nanobot
from nanobot.config.schema import Config
from nanobot.data_access import (
    DataStartupGrant,
    RuntimeEngine,
    data_access,
    finish_data_handoff,
    runtime_owner,
)
from nanobot.gateway.runtime import (
    GatewayHealthIdentity,
    GatewayInstance,
    GatewayRuntime,
    GatewayStartOptions,
)
from nanobot.installation_lock import file_access
from nanobot.update_backup import BackupSource, ensure_backup, unique_sources, verify_backup
from nanobot.update_profiles import (
    ProfileReceipt,
    _profile_id,  # pyright: ignore[reportPrivateUsage]
    inspect_profiles,
)
from nanobot.utils.atomic_file import atomic_write_lines, read_atomic_bytes

_TOKEN = "NANOBOT_CUTOVER_STARTUP_TOKEN"
_TIMEOUT = 90
_SMOKE_PROMPT = "Reply with the single word ready to confirm this runtime handoff."
_Phase = Literal["reserving", "prepared", "parked", "activating", "verified", "complete"]
_RetryOutcome = Literal["failed", "cancelled", "not_admitted"]


class VerificationAttempt(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    chat_id: str
    turn_id: str
    run_id: str
    candidate: RuntimeEngine
    outcome: _RetryOutcome
    history_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class CutoverJob(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)

    id: str = Field(pattern=r"^[a-f0-9-]{36}$")
    source: RuntimeEngine
    candidate: RuntimeEngine
    phase: _Phase
    port: int = Field(ge=1, le=65535)
    config_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    environment: str
    version: str
    rollback: bool = False
    run_id: str | None = None
    chat_id: str | None = None
    history_sha256: str | None = None
    verification_id: str | None = Field(default=None, pattern=r"^[a-f0-9-]{36}$")
    previous_verifications: list[VerificationAttempt] = Field(default_factory=list)

    @property
    def verification_turn(self) -> str:
        return f"cutover:{self.verification_id or self.id}"


@dataclass(frozen=True)
class CutoverProfile:
    home: Path
    control: Path

    @classmethod
    def select(cls, home: Path) -> CutoverProfile:
        if sys.platform != "linux" or not home.is_absolute() or home != home.resolve():
            raise ValueError("Shared runtime cutover requires an absolute canonical Linux profile home")
        account = Path.home().resolve()
        root = account / ".nanobot/updates/runtime-cutover/profiles"
        if home == account or account.is_relative_to(home) or home.is_relative_to(account / ".nanobot"):
            raise ValueError("Use a dedicated private instance home outside the account's .nanobot directory")
        if not str(home).isascii() or not str(root).isascii():
            raise ValueError("Shared runtime ownership requires ASCII path identities")
        digest = hashlib.sha256(os.fsencode(home)).hexdigest()
        return cls(home, root / digest)

    @property
    def config(self) -> Path:
        return self.home / "config/config.json"

    @property
    def workspace(self) -> Path:
        return self.home / "workspace"

    @property
    def sessions(self) -> Path:
        return self.config.parent / "sessions"

    @property
    def session_database(self) -> Path:
        from nanobot.cli.typescript_gateway import _private  # pyright: ignore[reportPrivateUsage]

        identity = self.workspace / ".nanobot/workspace-id"
        if not identity.exists() or _private(identity).st_size > 128:
            raise ValueError("Start the original Python runtime to initialize its workspace identity")
        workspace_id = identity.read_text(encoding="utf-8").strip()
        if not re.fullmatch(r"[0-9a-f]{32}", workspace_id):
            raise ValueError("Invalid shared session workspace identity")
        directory = self.sessions / workspace_id
        marker = directory / ".workspace"
        if _private(marker).st_size > 4096 or marker.read_text(encoding="utf-8").strip() != str(self.workspace):
            raise ValueError("The session namespace belongs to a different workspace")
        return directory / "sessions.sqlite3"

    @property
    def manifest(self) -> Path:
        return self.control / "pilot.json"

    @property
    def roots(self) -> tuple[Path, Path]:
        return (self.home, self.manifest)

    @property
    def sources(self) -> tuple[BackupSource, ...]:
        from nanobot.data_access import profile_data_paths

        data_dir = self.config.parent
        stores = (*profile_data_paths(home=self.home, data_dir=data_dir, config=self.config, workspace=self.workspace),
                  *(data_dir / name for name in ("staging", "runtime-data", "plugin-data", "mcp",
                                                "cli-apps", "whatsapp-agent")))
        return unique_sources([BackupSource(str(path)) for path in stores])

    def directory(self, identifier: str) -> Path:
        if str(UUID(identifier)) != identifier:
            raise ValueError("Invalid runtime handoff job")
        return self.control / "jobs" / identifier

    def save(self, job: CutoverJob, **changes: Any) -> CutoverJob:
        if changes:
            job = CutoverJob.model_validate({**job.model_dump(), **changes})
        directory = self.directory(job.id)
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        _write(directory / "job.json", job.model_dump())
        _write(self.control / "current.json", {"id": job.id})
        return job

    def read(self, identifier: str | None = None) -> CutoverJob | None:
        if identifier is None:
            try:
                identifier = _read(self.control / "current.json").get("id")
            except FileNotFoundError:
                return None
        if not isinstance(identifier, str):
            raise ValueError("Invalid runtime handoff pointer")
        job = CutoverJob.model_validate(_read(self.directory(identifier) / "job.json"))
        if job.id != identifier:
            raise ValueError("Runtime handoff job identity changed")
        return job

    def instance(self, runtime: RuntimeEngine, port: int) -> tuple[GatewayInstance, GatewayStartOptions]:
        from nanobot.config.home import set_home_path

        set_home_path(self.home)
        if runtime == "typescript":
            from nanobot.cli.typescript_gateway import TypeScriptProfile

            pilot = TypeScriptProfile.open(self.manifest)
            return pilot.instance, pilot.options(port)
        instance = GatewayInstance.resolve(config_path=self.config)
        return instance, instance.start_options(port=port)


def _write(path: Path, value: object) -> None:
    atomic_write_lines(path, [json.dumps(value, sort_keys=True)])
    path.chmod(0o600)


def _read(path: Path) -> dict[str, Any]:
    from nanobot.cli.typescript_gateway import _metadata  # pyright: ignore[reportPrivateUsage]

    return dict(_metadata(path))


def _digest(profile: CutoverProfile) -> str:
    from nanobot.cli.typescript_gateway import _private  # pyright: ignore[reportPrivateUsage]

    if _private(profile.config).st_size > 2 * 1024 * 1024:
        raise ValueError("Cutover configuration exceeds the private profile limit")
    return hashlib.sha256(read_atomic_bytes(profile.config)).hexdigest()


def _config(profile: CutoverProfile, port: int) -> Config:
    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.cli.typescript_gateway import _private  # pyright: ignore[reportPrivateUsage]
    from nanobot.config.loader import load_config
    from nanobot.config.runtime_owner import require_typescript_tool_compatibility

    for directory in (profile.home, profile.config.parent, profile.sessions, profile.workspace):
        _private(directory, directory=True)
    _digest(profile)
    require_typescript_tool_compatibility(profile.config)
    config = load_config(profile.config)
    defaults, tools = config.agents.defaults, config.tools
    websocket = WebSocketConfig.model_validate(config.channels.model_dump().get("websocket", {}))
    if (config.workspace_path != profile.workspace or config.gateway.host != "127.0.0.1"
            or not websocket.enabled or websocket.host != "127.0.0.1"
            or not websocket.token_issue_secret or not websocket.websocket_requires_token
            or websocket.port in (0, port) or websocket.unix_socket_path or websocket.public_ws_url
            or websocket.trusted_proxy_auth or websocket.ssl_certfile or websocket.ssl_keyfile
            or websocket.path not in ("/", "/ws")):
        raise ValueError("Cutover requires the private workspace and authenticated loopback gateway ports")
    for name, value in config.channels.model_dump().items():
        if name != "websocket" and isinstance(value, dict) and cast(dict[str, object], value).get("enabled"):
            raise ValueError("Shared cutover cannot activate external channels")
    if (defaults.dream.enabled or config.gateway.heartbeat.enabled or defaults.langfuse_enabled
            or defaults.session_ttl_minutes or config.transcription.enabled or tools.mcp_servers
            or tools.cli_apps.enable or tools.image_generation.enabled
            or tools.webui_allow_remote_package_install):
        raise ValueError("Disable background work and external tools before using shared cutover")
    if (defaults.provider != "openai" or defaults.model_preset is not None or defaults.fallback_models
            or not defaults.model.strip() or config.network.proxy or config.providers.openai.use_proxy):
        raise ValueError("Shared cutover requires one explicitly configured OpenAI-compatible text provider")
    provider = config.providers.openai
    endpoint = urlsplit(provider.api_base or "")
    if (not provider.api_key or "${" in provider.api_key or websocket.token_issue_secret.startswith("${")
            or (endpoint.scheme != "https" and (endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1"))
            or not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment):
        raise ValueError("Shared cutover requires a direct provider endpoint and explicit private credentials")
    for owner in (profile.workspace / "cron", profile.config.parent / "cron"):
        _require_empty_automations(owner, "jobs.json", "jobs", ())
    _require_empty_automations(profile.workspace / "triggers", "triggers.json", "triggers",
                               ("inbox", "processing", "failed", "runs"))
    return config


def _require_empty_automations(root: Path, name: str, key: str, directories: tuple[str, ...]) -> None:
    if not root.exists():
        return
    for entry in root.iterdir():
        if entry.is_symlink():
            raise ValueError("Scheduled jobs and local triggers require ordinary local stores")
        if entry.name == ".lock":
            continue
        if entry.name in directories and entry.is_dir() and not any(entry.iterdir()):
            continue
        if entry.name == name and entry.is_file() and entry.stat().st_size <= 2 * 1024 * 1024:
            raw: object = json.loads(entry.read_bytes())
            if isinstance(raw, dict) and cast(dict[str, object], raw).get(key) == []:
                continue
        raise ValueError("Scheduled jobs and local triggers must be resolved before shared cutover")


def _check_database(profile: CutoverProfile, *, target: RuntimeEngine | None = None) -> None:
    from nanobot.llm_usage.store import SCHEMA_VERSION
    from nanobot.session.sqlite_store import _SCHEMA_MIGRATIONS  # pyright: ignore[reportPrivateUsage]
    from nanobot.session.typescript_eligibility import validate_session_database_numbers

    session_db = profile.session_database
    usage_db = profile.config.parent / "llm_usage.sqlite3"
    for path, version in ((session_db, len(_SCHEMA_MIGRATIONS)), (usage_db, SCHEMA_VERSION)):
        if path == usage_db and not path.exists():
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError("Start the original Python runtime to finish session initialization before cutover")
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            if db.execute("PRAGMA user_version").fetchone()[0] != version:
                raise ValueError("Profile uses a database schema outside the compatible cutover range")
            if db.execute("PRAGMA quick_check(1)").fetchone() != ("ok",):
                raise ValueError("Profile database requires repair before runtime handoff")
            if path == session_db and (
                db.execute("SELECT 1 FROM checkpoints LIMIT 1").fetchone()
                or db.execute("SELECT 1 FROM pending_inputs LIMIT 1").fetchone()
                or db.execute(
                    "SELECT 1 FROM sessions WHERE json_extract(metadata, '$.pending_user_turn') "
                    "OR json_type(metadata, '$.runtime_checkpoint') = 'object' LIMIT 1"
                ).fetchone()
            ):
                raise ValueError("Resolve pending turns and recovery checkpoints before runtime handoff")
            if path == session_db and target == "typescript":
                validate_session_database_numbers(db)


def _history_digest(profile: CutoverProfile, *, excluded_chat: str | None = None) -> str:
    """Compare committed canonical and display data independent of WAL layout."""
    digest = hashlib.sha256()
    with closing(sqlite3.connect(profile.session_database.as_uri() + "?mode=ro",
                                 uri=True, timeout=2)) as db:
        db.execute("BEGIN")
        # These are the complete persisted rows of the checked session schema.
        # Replay offsets, history revisions and previews affect protected reads.
        for table, order, scope in (
            ("storage_meta", "key", None),
            ("sessions", "key", "key"),
            ("messages", "session_key, position", "session_key"),
            ("checkpoints", "session_key", "session_key"),
            ("pending_inputs", "session_key, kind, position", "session_key"),
            ("history_heads", "session_key", "session_key"),
            ("history_turns", "session_key, ordinal", "session_key"),
            ("history_entries", "session_key, turn_ordinal, position", "session_key"),
            ("session_archives", "key", None),
        ):
            statement = f"SELECT * FROM {table} ORDER BY {order}"
            digest.update(statement.encode())
            rows = (
                db.execute(f"SELECT * FROM {table} WHERE {scope}!=? ORDER BY {order}",
                           (f"websocket:{excluded_chat}",))
                if scope is not None and excluded_chat is not None else db.execute(statement)
            )
            for row in rows:
                digest.update(json.dumps(row, ensure_ascii=False).encode())
                digest.update(b"\n")
    return digest.hexdigest()


def _manifest(profile: CutoverProfile, config: Config, job: CutoverJob) -> None:
    source = profile.control / "no-source-writes"
    _write(profile.manifest, {
        "schema_version": 1, "runtime": "typescript", "version": job.version,
        "provenance": "shared-cutover", "home": str(profile.home), "account": str(Path.home().resolve()),
        "source": {"configRoot": str(source / "config"), "stateRoot": str(source / "state"),
                   "workspaceRoot": str(source / "workspace")},
        "target": {"configRoot": str(profile.config.parent), "stateRoot": str(profile.sessions),
                   "workspaceRoot": str(profile.workspace)},
        "source_snapshot": {"cutover": job.id},
        "external_owners_disabled": ["delivery", "channels", "cli", "plugins", "mcp",
                                     "write_recovery", "cron", "triggers", "dream", "subagents"],
        "services": {"providers": [{"providerBase": config.providers.openai.api_base,
                                    "apiKey": config.providers.openai.api_key}], "httpOrigins": []},
        "model": config.agents.defaults.model,
    })


def _request_digest(profile: CutoverProfile, job: CutoverJob) -> str:
    return hashlib.sha256(
        json.dumps([str(profile.home), job.id, job.source, job.config_sha256], separators=(",", ":")).encode(),
    ).hexdigest()


def _verify_snapshot(profile: CutoverProfile, job: CutoverJob) -> None:
    try:
        verify_backup(profile.directory(job.id), profile.sources, _request_digest(profile, job))
    except FileNotFoundError as exc:
        raise ValueError("The original cutover snapshot is missing; restore it before resuming this handoff") from exc


def _prepare(profile: CutoverProfile, job: CutoverJob) -> CutoverJob:
    from nanobot.cli.typescript_package import TypeScriptPackage

    with data_access(profile.roots, updating=True, job_id=job.id) as lease:
        lease.validate_runtime_scope(job.source)
        if _digest(profile) != job.config_sha256:
            raise ValueError("Configuration changed since this runtime handoff was recorded")
        config = _config(profile, job.port)
        if job.candidate == "typescript":
            TypeScriptPackage.installed()
        _check_database(profile, target=job.candidate)
        lease.reserve()
        lease.stage_runtime_owner(job.source, job.candidate)
        ensure_backup(profile.directory(job.id), profile.sources, _request_digest(profile, job), mutated=False)
        if job.candidate == "typescript":
            _manifest(profile, config, job)
        return profile.save(job, phase="prepared", history_sha256=_history_digest(profile))


def _receipt(profile: CutoverProfile, job: CutoverJob, *, maintenance: bool | None) -> ProfileReceipt | None:
    instance, _ = profile.instance(job.candidate, job.port)
    participant = _profile_id(str(instance.paths.state_path.resolve()))
    for observed in inspect_profiles(job.environment):
        current = observed.receipt
        if current.id != participant:
            continue
        if (observed.state != "running" or current.version != job.version
                or current.update_job_id != job.id or current.config != str(profile.config)
                or current.home != str(profile.home) or current.workspace != str(profile.workspace)
                or current.port != job.port or current.launch is None or current.launch.runtime != job.candidate):
            return None
        if GatewayRuntime(paths=current.runtime_paths).verify_ready(
            current.health_identity, maintenance=maintenance,
        ):
            return current
    return None


def _await_receipt(profile: CutoverProfile, job: CutoverJob, *, maintenance: bool) -> ProfileReceipt:
    deadline = time.monotonic() + _TIMEOUT
    while time.monotonic() < deadline:
        if current := _receipt(profile, job, maintenance=maintenance):
            return current
        time.sleep(0.1)
    raise ValueError("The reviewed gateway did not confirm readiness; inspect its saved log and resume the handoff")


def _verify_baseline(profile: CutoverProfile, job: CutoverJob) -> None:
    if _digest(profile) != job.config_sha256:
        raise ValueError("The candidate changed the original configuration during startup")
    if job.history_sha256 is None or _history_digest(profile) != job.history_sha256:
        raise ValueError("The candidate changed committed session history during protected startup")


def _verify_parked(profile: CutoverProfile, job: CutoverJob, parked: ProfileReceipt) -> None:
    _check_database(profile)
    _verify_baseline(profile, job)
    current = _receipt(profile, job, maintenance=True)
    if current is None or current.health_identity != parked.health_identity:
        raise ValueError("The parked candidate changed during startup verification")


def _spawn(profile: CutoverProfile, job: CutoverJob, grant: DataStartupGrant) -> None:
    instance, options = profile.instance(job.candidate, job.port)

    def spawn(_command: list[str], **kwargs: Any) -> subprocess.Popen[bytes] | subprocess.Popen[str]:
        kwargs["env"] = {**kwargs["env"], _TOKEN: grant.token}
        return subprocess.Popen([sys.executable, "-m", "nanobot.runtime_cutover", str(profile.home), job.id,
                                 grant.participant], cwd=profile.home, text=False, **kwargs)

    result = GatewayRuntime(paths=instance.paths, popen=spawn).start_background(options)
    if not result.ok:
        raise ValueError("The cutover candidate could not start; inspect its saved gateway log")


def _park(profile: CutoverProfile, job: CutoverJob) -> CutoverJob:
    if job.phase == "reserving":
        job = _prepare(profile, job)
    with data_access(profile.roots, job_id=job.id) as lease:
        _verify_snapshot(profile, job)
        parked = _receipt(profile, job, maintenance=True)
        if parked is None:
            instance, _ = profile.instance(job.candidate, job.port)
            if not GatewayRuntime(paths=instance.paths).status().running:
                participant = _profile_id(str(instance.paths.state_path.resolve()))
                if job.candidate == "typescript":
                    grant = lease.grant_startup(participant, profile.roots)
                else:
                    grant = lease.grant_profile_startup(participant, home=profile.home, data_dir=profile.config.parent,
                                                        config=profile.config, workspace=profile.workspace)
                _spawn(profile, job, grant)
            parked = _await_receipt(profile, job, maintenance=True)
        _verify_parked(profile, job, parked)
        return profile.save(job, phase="parked", run_id=parked.run_id)


@dataclass(frozen=True)
class CutoverStartup:
    profile: CutoverProfile
    job: CutoverJob
    grant: DataStartupGrant

    def validate_installation(self) -> None:
        current = self.profile.read(self.job.id)
        if (current is None or self.job.environment != str(Path(sys.prefix).resolve())
                or self.job.version != nanobot.__version__ or current.candidate != self.job.candidate
                or current.phase not in ("prepared", "parked", "activating")
                or _digest(self.profile) != self.job.config_sha256):
            raise ValueError("Cutover startup does not match its reviewed job and installation")

    def validate_profile(self, current: ProfileReceipt) -> None:
        if (current.id != self.grant.participant or current.config != str(self.profile.config)
                or current.home != str(self.profile.home) or current.workspace != str(self.profile.workspace)
                or current.port != self.job.port or current.launch is None
                or current.launch.runtime != self.job.candidate):
            raise ValueError("Cutover candidate does not match the reviewed instance")

    async def wait_for_activation(self, identity: GatewayHealthIdentity) -> None:
        decision = self.profile.directory(self.job.id) / "activation.json"
        while True:
            job = self.profile.read(self.job.id)
            if job is None or job.candidate != self.job.candidate or job.phase == "complete":
                raise ValueError("The protected cutover startup is no longer selected")
            if job.phase == "activating":
                try:
                    if _read(decision) == asdict(identity):
                        return
                except FileNotFoundError:
                    pass
            await asyncio.sleep(0.1)


def _candidate(home: Path, identifier: str, participant: str) -> None:
    from nanobot.cli.gateway_runtime import _run_gateway
    from nanobot.cli.runtime_config import _load_runtime_config
    from nanobot.cli.typescript_gateway import TypeScriptProfile, run_packaged_gateway
    from nanobot.utils.log_config import configure_console_logging
    from nanobot.utils.rotating_output import configure_background_output_from_env

    token = os.environ.pop(_TOKEN, "")
    profile = CutoverProfile.select(home)
    job = profile.read(identifier)
    if job is None:
        raise ValueError("The cutover candidate has no matching job")
    configure_background_output_from_env()
    configure_console_logging(sys.stderr, level="INFO")
    startup = CutoverStartup(profile, job, DataStartupGrant(identifier, participant, token))
    startup.validate_installation()
    instance, options = profile.instance(job.candidate, job.port)
    if job.candidate == "typescript":
        raise SystemExit(run_packaged_gateway(TypeScriptProfile.open(profile.manifest), options, startup=startup))
    config = _load_runtime_config(str(profile.config))
    _run_gateway(config, port=job.port, gateway_instance=instance, update_startup=startup)


def _inspect(profile: CutoverProfile) -> dict[str, Any]:
    owner = runtime_owner(profile.roots)
    job = profile.read()
    return {
        "profile": str(profile.home), "owner": owner.active if owner else "python",
        "profile_manifest": str(profile.manifest),
        "job": job.model_dump() if job else None,
    }


def inspect_cutover(home: Path) -> dict[str, Any]:
    return _inspect(CutoverProfile.select(home))


def _matching_job(profile: CutoverProfile) -> CutoverJob:
    job = profile.read()
    if job is None:
        raise ValueError("The selected profile has no runtime handoff job")
    if job.environment != str(Path(sys.prefix).resolve()) or job.version != nanobot.__version__:
        raise ValueError("Resume the cutover with its original installed nanobot version")
    return job


def begin_cutover(home: Path, target: RuntimeEngine, port: int, *, rollback: bool = False) -> dict[str, Any]:
    profile = CutoverProfile.select(home)
    profile.control.mkdir(parents=True, mode=0o700, exist_ok=True)
    with file_access(profile.control / "coordinator.lock", exclusive=True):
        previous = profile.read()
        if previous is not None and previous.phase != "complete":
            raise ValueError("An unfinished handoff already exists; use cutover resume or rollback")
        owner = runtime_owner(profile.roots)
        source = owner.active if owner else "python"
        if source == target:
            raise ValueError(f"The profile is already selected for {target}")
        job_id = str(uuid4())
        with data_access(profile.roots, updating=True, job_id=job_id) as lease:
            lease.validate_runtime_scope(source)
            _config(profile, port)
            _check_database(profile, target=target)
            job = profile.save(CutoverJob(
                id=job_id, source=source, candidate=target, phase="reserving", port=port,
                config_sha256=_digest(profile), environment=str(Path(sys.prefix).resolve()), version=nanobot.__version__,
                rollback=rollback,
            ))
        _park(profile, job)
        return _inspect(profile)


def _smoke_records(
    profile: CutoverProfile, job: CutoverJob, *, exact_attempt: bool = False,
) -> tuple[list[tuple[object, object]], list[tuple[object, object, object, object]]]:
    key = f"websocket:{job.chat_id}"
    with closing(sqlite3.connect(profile.session_database.as_uri() + "?mode=ro",
                                 uri=True, timeout=2)) as db:
        db.execute("BEGIN")
        records = db.execute(
            "SELECT json_extract(record, '$.role'), json_extract(record, '$.content') "
            "FROM messages WHERE session_key=? ORDER BY position",
            (key,),
        ).fetchall()
        terminal = db.execute(
            """SELECT json_extract(terminal.record, '$.turn_id'),
                      json_extract(terminal.record, '$.phase'),
                      json_extract(terminal.record, '$.content.outcome'),
                      json_extract(terminal.record, '$.content.transcript_incomplete')
               FROM history_entries AS terminal
               WHERE terminal.session_key=? AND terminal.kind='completion'
                 AND EXISTS (
                   SELECT 1 FROM history_entries AS input
                   WHERE input.session_key=terminal.session_key AND input.turn_ordinal=terminal.turn_ordinal
                     AND input.kind='input' AND json_extract(input.record, '$.turn_id')=?
                     AND json_extract(input.record, '$.content.text')=?
                 )
               LIMIT 2""",
            (key, job.verification_turn, _SMOKE_PROMPT),
        ).fetchall()
        if exact_attempt and terminal:
            entries = db.execute(
                "SELECT kind, json_extract(record, '$.turn_id') FROM history_entries "
                "WHERE session_key=? AND kind IN ('input', 'completion') "
                "ORDER BY turn_ordinal, position LIMIT 3", (key,),
            ).fetchall()
            if entries != [("input", job.verification_turn), ("completion", job.verification_turn)]:
                raise ValueError("Reverify found ambiguous verification input or terminal evidence")
    return records, terminal


def _accepted_smoke_input(records: list[tuple[object, object]]) -> bool:
    if not records:
        return False
    role, text = records[0]
    return (role == "user" and isinstance(text, str)
            and (text == _SMOKE_PROMPT or text.startswith(_SMOKE_PROMPT + "\n")))


def _require_smoke_success(profile: CutoverProfile, job: CutoverJob) -> None:
    records, terminal = _smoke_records(profile, job)
    if (not _accepted_smoke_input(records)
            or not any(role == "assistant" and isinstance(content, str) and content.strip()
                       for role, content in records[1:])
            or terminal != [(job.verification_turn, "complete", "completed", None)]):
        raise ValueError("The recorded cutover verification turn lacks durable successful completion; inspect it before retrying")


async def _smoke_turn(profile: CutoverProfile, job: CutoverJob) -> None:
    import httpx
    from websockets.asyncio.client import connect

    from nanobot.channels.websocket.runtime import WebSocketConfig
    from nanobot.config.loader import load_config

    websocket = WebSocketConfig.model_validate(load_config(profile.config).channels.model_dump().get("websocket", {}))
    async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
        response = await client.get(
            f"http://127.0.0.1:{websocket.port}/webui/bootstrap",
            headers={"Authorization": f"Bearer {websocket.token_issue_secret}"},
        )
        response.raise_for_status()
        bootstrap = cast(dict[str, Any], response.json())
    websocket_path = bootstrap.get("ws_path")
    token = bootstrap.get("token")
    if websocket_path not in ("/", "/ws") or not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_.~-]+", token):
        raise ValueError("The candidate did not issue a local cutover credential")
    async with asyncio.timeout(45), connect(
        f"ws://127.0.0.1:{websocket.port}{websocket_path}?token={token}",
        proxy=None,
    ) as socket:
        turn_id = job.verification_turn
        await socket.send(json.dumps({
            "type": "message", "chat_id": job.chat_id, "turn_id": turn_id,
            "webui": True, "content": _SMOKE_PROMPT,
        }))
        async for message in socket:
            frame = cast(dict[str, object], json.loads(message))
            if frame.get("event") == "error":
                raise ValueError("The candidate refused the cutover verification turn")
            if (frame.get("event") == "turn_end" and frame.get("chat_id") == job.chat_id
                    and frame.get("turn_id") == turn_id):
                # Python's live wire contract omits the outcome for success.
                outcome = frame.get("outcome", "completed" if job.candidate == "python" else None)
                if outcome != "completed":
                    raise ValueError("The candidate verification turn ended without success")
                return
    raise ValueError("The candidate closed before finishing the cutover verification turn")


def _published_activation(profile: CutoverProfile, job: CutoverJob) -> bool:
    if job.phase != "activating" or job.run_id is None:
        return False
    try:
        decision = _read(profile.directory(job.id) / "activation.json")
    except FileNotFoundError:
        return False
    instance, _ = profile.instance(job.candidate, job.port)
    return decision == asdict(GatewayHealthIdentity(
        _profile_id(str(instance.paths.state_path.resolve())), job.run_id, job.version,
    ))


def _prepare_replacement(profile: CutoverProfile, job: CutoverJob) -> CutoverJob:
    """Capture the current committed state after a previously activated run stops."""
    with data_access(profile.roots, updating=True, job_id=job.id):
        _verify_snapshot(profile, job)
        if _digest(profile) != job.config_sha256:
            raise ValueError("Configuration changed since this runtime handoff was recorded")
        _check_database(profile)
        if _published_activation(profile, job):
            if job.chat_id is not None:
                _require_smoke_success(profile, job)
            baseline = _history_digest(profile)
        else:
            _verify_baseline(profile, job)
            baseline = job.history_sha256
        return profile.save(job, phase="prepared", run_id=None, chat_id=None, history_sha256=baseline)


def _activate(profile: CutoverProfile, job: CutoverJob) -> CutoverJob:
    if job.phase == "verified":
        _verify_snapshot(profile, job)
        finish_data_handoff(profile.roots, job_id=job.id)
        return profile.save(job, phase="complete")
    if job.phase == "reserving":
        job = _park(profile, job)
    active = _receipt(profile, job, maintenance=False)
    parked = _receipt(profile, job, maintenance=True)
    if active is None and parked is None:
        if job.phase == "activating":
            job = _prepare_replacement(profile, job)
        job = _park(profile, job)
        parked = _await_receipt(profile, job, maintenance=True)
    with data_access(profile.roots, job_id=job.id) as lease:
        directory = profile.directory(job.id)
        _verify_snapshot(profile, job)
        if active is None and parked is not None:
            _verify_parked(profile, job, parked)
            job = profile.save(job, phase="activating", run_id=parked.run_id)
            _write(directory / "activation.json", asdict(parked.health_identity))
            active = _await_receipt(profile, job, maintenance=False)
        if (active is None or active.run_id != job.run_id
                or job.phase != "activating" or _read(directory / "activation.json") != asdict(active.health_identity)):
            raise ValueError("Activation did not confirm the same protected process")
        if job.chat_id is None:
            # Saving the chat identity records dispatch intent. Retry can inspect
            # that turn, but cannot know that an empty chat was never submitted.
            job = profile.save(job, chat_id=str(uuid4()))
            asyncio.run(_smoke_turn(profile, job))
        _require_smoke_success(profile, job)
        if _digest(profile) != job.config_sha256:
            raise ValueError("The candidate changed the original configuration")
        _check_database(profile)
        confirmed = _receipt(profile, job, maintenance=False)
        if confirmed is None or confirmed.run_id != active.run_id:
            raise ValueError("The verified candidate stopped before the owner commit")
        lease.commit_runtime_owner(job.candidate)
        job = profile.save(job, phase="verified")
        lease.release_reservation()
        return profile.save(job, phase="complete")


def resume_cutover(home: Path, *, park: bool = False) -> dict[str, Any]:
    profile = CutoverProfile.select(home)
    with file_access(profile.control / "coordinator.lock", exclusive=True):
        job = _matching_job(profile)
        if job.phase != "complete":
            if park:
                if (job.phase == "verified" or _published_activation(profile, job)
                        or (job.phase == "activating" and _receipt(profile, job, maintenance=False) is not None)):
                    raise ValueError("Activation has already been approved; inspect the job or resume without --park")
                _park(profile, job)
            else:
                _activate(profile, job)
        return _inspect(profile)


def _stop_candidate(profile: CutoverProfile, job: CutoverJob, *, exact_run: bool = False) -> None:
    if job.phase in ("reserving", "prepared"):
        # Before the first candidate starts there is no process to stop. A
        # prepared job can have died just after launching, so inspect it too.
        if not profile.manifest.exists() and job.candidate == "typescript":
            return
    instance, _ = profile.instance(job.candidate, job.port)
    runtime = GatewayRuntime(paths=instance.paths)
    if not runtime.status().running:
        return
    participant = _profile_id(str(instance.paths.state_path.resolve()))
    current = next((item for item in inspect_profiles(job.environment) if item.receipt.id == participant), None)
    if (current is None or current.state != "running" or current.receipt.update_job_id != job.id
            or current.receipt.config != str(profile.config)
            or exact_run and current.receipt.run_id != job.run_id):
        raise ValueError("The running process does not match the cutover job; stop its owner before retrying")
    if not runtime.stop().ok:
        raise ValueError("The cutover candidate did not stop gracefully")


def _reverification_evidence(profile: CutoverProfile, job: CutoverJob) -> VerificationAttempt:
    owner = runtime_owner(profile.roots)
    if (owner is None or (owner.job_id, owner.active, owner.candidate) != (job.id, job.source, job.candidate)
            or job.run_id is None or job.chat_id is None or not _published_activation(profile, job)):
        raise ValueError("Reverify requires the same active cutover reservation and recorded verification")
    _verify_snapshot(profile, job)
    if _digest(profile) != job.config_sha256:
        raise ValueError("Configuration changed since this runtime handoff was recorded")
    _check_database(profile, target=job.candidate)
    records, terminal = _smoke_records(profile, job, exact_attempt=True)
    outcome: _RetryOutcome
    if not records and not terminal:
        outcome = "not_admitted"
    elif (_accepted_smoke_input(records) and all(role == "assistant" for role, _ in records[1:])
          and terminal in ([(job.verification_turn, "complete", "failed", None)],
                           [(job.verification_turn, "complete", "cancelled", None)])):
        outcome = "failed" if terminal[0][2] == "failed" else "cancelled"
    else:
        raise ValueError("Reverify requires a settled failed or cancelled verification, or unchanged history after unsent intent")
    # The verification chat is the only session allowed to change. The
    # empty-intent path requires the entire database to match the baseline.
    excluded_chat = None if outcome == "not_admitted" else job.chat_id
    if _history_digest(profile, excluded_chat=excluded_chat) != job.history_sha256:
        raise ValueError("Reverify refused changes to committed history outside the settled verification")
    return VerificationAttempt(
        chat_id=job.chat_id, turn_id=job.verification_turn, run_id=job.run_id, candidate=job.candidate,
        outcome=outcome, history_sha256=_history_digest(profile),
    )


def reverify_cutover(home: Path) -> dict[str, Any]:
    """Approve a fresh verification while retaining the original handoff fence."""
    profile = CutoverProfile.select(home)
    with file_access(profile.control / "coordinator.lock", exclusive=True):
        job = _matching_job(profile)
        if job.phase != "activating" or job.chat_id is None:
            raise ValueError("Reverify requires an unfinished handoff with a recorded verification intent")
        with data_access(profile.roots, job_id=job.id):
            original = _reverification_evidence(profile, job)
        _stop_candidate(profile, job, exact_run=True)
        with data_access(profile.roots, updating=True, job_id=job.id) as lease:
            lease.validate_reservation()
            attempt = _reverification_evidence(profile, job)
            if attempt != original:
                raise ValueError("Verification evidence changed while the candidate was stopping; inspect the saved handoff")
            job = profile.save(
                job, phase="prepared", run_id=None, chat_id=None, history_sha256=attempt.history_sha256,
                verification_id=str(uuid4()), previous_verifications=[*job.previous_verifications, attempt],
            )
        _activate(profile, job)
        return _inspect(profile)


def rollback_cutover(home: Path) -> dict[str, Any]:
    profile = CutoverProfile.select(home)
    with file_access(profile.control / "coordinator.lock", exclusive=True):
        job = _matching_job(profile)
        if job.rollback:
            # Keep the selected direction and verification identity on retry.
            if job.phase != "complete":
                _activate(profile, job)
            return _inspect(profile)
        if job.phase != "complete":
            if job.phase == "verified":
                _activate(profile, job)
            else:
                owner = runtime_owner(profile.roots)
                if owner is not None and owner.job_id is None and owner.active != job.source:
                    raise ValueError("The owner change was committed; resume to finish, then roll back")
                _stop_candidate(profile, job)
                with data_access(profile.roots, updating=True, job_id=job.id) as lease:
                    lease.validate_runtime_scope(job.source)
                    if _digest(profile) != job.config_sha256:
                        raise ValueError("Configuration changed since this runtime handoff was recorded")
                    _config(profile, job.port)
                    _check_database(profile, target=job.source)
                    if job.phase == "reserving":
                        lease.reserve()
                        ensure_backup(profile.directory(job.id), profile.sources, _request_digest(profile, job),
                                      mutated=False)
                    else:
                        _verify_snapshot(profile, job)
                        if not _published_activation(profile, job):
                            _verify_baseline(profile, job)
                        lease.reserve()
                    lease.stage_runtime_owner(job.source, job.source)
                    job = profile.save(job, candidate=job.source, rollback=True, phase="prepared",
                                       run_id=None, chat_id=None, verification_id=None,
                                       history_sha256=_history_digest(profile))
                _activate(profile, job)
                return _inspect(profile)
    owner = runtime_owner(profile.roots)
    if owner is None or owner.active == job.source:
        return _inspect(profile)
    # A completed handoff starts a new reverse job and snapshots current data.
    begin_cutover(home, job.source, job.port, rollback=True)
    return resume_cutover(home)


if __name__ == "__main__":
    _candidate(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
