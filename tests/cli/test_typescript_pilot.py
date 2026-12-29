"""Real copied-profile isolation and WAL admission, using synthetic private stores."""
import hashlib
import json
import sqlite3
from pathlib import Path

import pytest

from nanobot.cli.typescript_pilot_profile import create_private_pilot, read_services


def fixture(tmp_path: Path) -> tuple[dict[str, str], Path]:
    roots = {name: str(tmp_path / leaf) for name, leaf in zip(("configRoot", "stateRoot", "workspaceRoot"), ("source-config", "source-state", "source-workspace"))}
    for root in roots.values():
        Path(root).mkdir(mode=0o700)
    config = Path(roots["configRoot"])
    (config / "config.json").write_text(json.dumps({"agents": {"defaults": {"workspace": roots["workspaceRoot"]}}, "providers": {"openai": {"apiKey": "SOURCE_PRIVATE_KEY", "apiBase": "https://source.invalid/v1"}}}))
    (config / "auth").mkdir()
    (config / "auth/token.json").write_text('{"token":"SOURCE_AUTH_TOKEN"}')
    services = tmp_path / "services.json"
    services.write_text(json.dumps({"providers": [{"providerBase": "http://127.0.0.1:12345/v1", "apiKey": "EXPLICIT_FIXTURE_KEY"}], "httpOrigins": []}))
    services.chmod(0o600)
    return roots, services


def create(tmp_path: Path, source: dict[str, str], services: Path) -> Path:
    return create_private_pilot(source=source, destination=tmp_path / "pilot", services_path=services, model="synthetic-model", provenance="synthetic-fixture", source_stopped=True)


def test_private_copy_uses_wal_and_remaps_without_source_credentials(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    source, services = fixture(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("NANOBOT_AGENTS__DEFAULTS__MODEL", "ENVIRONMENT_MUST_NOT_WIN")
    state = Path(source["stateRoot"])
    workspace = Path(source["workspaceRoot"])
    (workspace / "note.txt").write_text("synthetic note")
    project_json = b'{// project JSONC is an executable workspace asset, not managed state\n"path":"untouched"}\n'
    (workspace / "tsconfig.json").write_bytes(project_json)
    with sqlite3.connect(workspace / "project.db") as project:
        project.execute("CREATE TABLE project(id TEXT PRIMARY KEY) WITHOUT ROWID")
        project.execute("INSERT INTO project VALUES(?)", (str(workspace),))
    database = sqlite3.connect(state / "fixture.sqlite3")
    try:
        database.execute("PRAGMA journal_mode=WAL")
        database.execute("PRAGMA wal_autocheckpoint=0")
        database.execute("CREATE TABLE facts(path TEXT, record TEXT, literal TEXT)")
        database.execute("INSERT INTO facts VALUES(?,?,?)", (str(workspace / "note.txt"), json.dumps({"path": str(workspace)}), "123"))
        database.commit()
        before = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for root in source.values() for path in Path(root).rglob("*") if path.is_file()}
        profile = create(tmp_path, source, services)
        raw = json.loads(profile.read_text())
        config = json.loads((profile.parent / "config/config.json").read_text())
        assert config["agents"]["defaults"]["model"] == "synthetic-model"
        assert config["providers"]["openai"]["apiKey"] == "EXPLICIT_FIXTURE_KEY"
        assert not (profile.parent / "config/auth").exists()
        assert "SOURCE_PRIVATE_KEY" not in json.dumps(config)
        assert config["tools"]["exec"]["sandbox"] == "bwrap"
        with sqlite3.connect(profile.parent / "state/fixture.sqlite3") as copied:
            path, record, literal = copied.execute("SELECT * FROM facts").fetchone()
        assert path == str(profile.parent / "workspace/note.txt")
        assert json.loads(record) == {"path": str(profile.parent / "workspace")}
        assert literal == "123"
        assert (profile.parent / "workspace/tsconfig.json").read_bytes() == project_json
        with sqlite3.connect(profile.parent / "workspace/project.db") as project:
            assert project.execute("SELECT id FROM project").fetchone()[0] == str(workspace)
        assert raw["external_owners_disabled"]
        assert {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for root in source.values() for path in Path(root).rglob("*") if path.is_file()} == before
        assert profile.stat().st_mode & 0o777 == 0o600
        assert profile.parent.stat().st_mode & 0o777 == 0o700
    finally:
        database.close()


@pytest.mark.parametrize("format", ["wal", "jsonl"])
def test_copy_refuses_unsafe_session_numbers_with_original_available(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, format: str) -> None:
    from contextlib import closing

    from nanobot.session.manager import SessionManager

    monkeypatch.setenv("HOME", str(tmp_path))
    source, services = fixture(tmp_path)
    state, workspace = Path(source["stateRoot"]), Path(source["workspaceRoot"])
    value = -12_345_678_901_234_567_891
    if format == "jsonl":
        path = state / "old.jsonl"
        raw = json.dumps({"_type": "metadata", "key": "websocket:old", "metadata": {"fixture": value}}) + "\n"
        path.write_text(raw)
        with pytest.raises(ValueError, match="number outside the TypeScript safe range"):
            create(tmp_path, source, services)
        assert path.read_text() == raw
        assert json.loads(path.read_text())["metadata"]["fixture"] == value
    else:
        manager = SessionManager(workspace, sessions_root=state)
        session = manager.get_or_create("websocket:large")
        session.add_message("user", "original")
        manager.save(session)
        database = manager.sessions_dir / "sessions.sqlite3"
        with closing(sqlite3.connect(database)) as live:
            live.execute("PRAGMA wal_autocheckpoint=0")
            live.execute("UPDATE messages SET record=?", (json.dumps({"role": "user", "content": "original", "fixture": value}),))
            live.commit()
            assert database.with_name(database.name + "-wal").stat().st_size > 32
            with pytest.raises(ValueError, match="number outside the TypeScript safe range"):
                create(tmp_path, source, services)
            with closing(sqlite3.connect(tmp_path / "source-export.sqlite3")) as exported:
                live.backup(exported)
                assert json.loads(exported.execute("SELECT record FROM messages").fetchone()[0])["fixture"] == value
    assert not (tmp_path / "pilot").exists()


@pytest.mark.parametrize("borrowed", ["stateRoot", "workspaceRoot"])
def test_source_ancestor_cannot_copy_config_and_auth(tmp_path: Path, borrowed: str) -> None:
    source, services = fixture(tmp_path)
    source[borrowed] = str(tmp_path)
    with pytest.raises(ValueError, match="must not contain config"):
        create(tmp_path, source, services)
    assert not (tmp_path / "pilot").exists()


def test_python_config_save_and_runtime_refuse_pilot_owner(tmp_path: Path) -> None:
    from nanobot.cli.runtime_config import _load_runtime_config
    from nanobot.config.loader import load_config, save_config

    source, services = fixture(tmp_path)
    profile = create(tmp_path, source, services)
    config_path = profile.parent / "config/config.json"
    before = config_path.read_bytes()
    config = load_config(config_path)
    with pytest.raises(ValueError, match="Python config writes are disabled"):
        save_config(config, config_path)
    with pytest.raises(ValueError, match="Python runtime access is disabled"):
        _load_runtime_config(str(config_path))
    assert config_path.read_bytes() == before


@pytest.mark.parametrize("provider,override,retained", [
    ("openai", "Dream preset", "Dream preset"),
    ("anthropic", "Dream preset", None),
    ("anthropic", "default", "default"),
])
def test_dream_profile_keeps_schedule_and_only_bound_model_override(
    tmp_path: Path, provider: str, override: str, retained: str | None,
) -> None:
    source, services = fixture(tmp_path)
    registry = json.loads(services.read_text())
    registry["dream"] = True
    services.write_text(json.dumps(registry))
    path = Path(source["configRoot"]) / "config.json"
    config = json.loads(path.read_text())
    config["agents"]["defaults"]["dream"] = {
        "enabled": True, "intervalH": 7, "cron": "12 3 * * *", "modelOverride": override,
    }
    config["modelPresets"] = {"Dream preset": {"model": "synthetic-dream", "provider": provider}}
    path.write_text(json.dumps(config))
    if retained is None:
        with pytest.warns(UserWarning, match="outside the copied provider scope"):
            profile = create(tmp_path, source, services)
        assert "projection_notes" in json.loads(profile.read_text())
    else:
        profile = create(tmp_path, source, services)
    projected = json.loads((profile.parent / "config/config.json").read_text())
    assert projected["agents"]["defaults"]["dream"] == {
        "enabled": False, "intervalH": 7, "cron": "12 3 * * *", "modelOverride": retained,
    }
    assert json.loads(path.read_text())["agents"]["defaults"]["dream"]["enabled"] is True


def test_cron_grant_copies_metadata_without_arming_source_jobs(tmp_path: Path) -> None:
    source, services = fixture(tmp_path)
    registry = json.loads(services.read_text())
    services.write_text(json.dumps({**registry, "cron": True}))
    cron = Path(source["configRoot"]) / "cron"
    cron.mkdir()
    job = {"id": "synthetic", "name": "Copied reminder", "enabled": True, "payload": {"message": "Synthetic work"}, "schedule": {"kind": "every", "everyMs": 60_000}, "state": {"nextRunAtMs": 200_000}}
    overlong = {**job, "id": "overlong", "payload": {"message": "x" * 32_001}}
    original = json.dumps({"version": 1, "jobs": [job, overlong]})
    (cron / "jobs.json").write_text(original)
    action = {"action": "update", "params": {**job, "state": {"next_run_at_ms": 200_001}}}
    (cron / "action.jsonl").write_text(json.dumps(action) + "\n")
    profile = create(tmp_path, source, services)
    owner = json.loads(profile.read_text())
    assert owner["services"]["cron"] is True
    assert "cron" not in owner["external_owners_disabled"]
    assert {"triggers", "delivery", "channels", "write_recovery"}.issubset(owner["external_owners_disabled"])
    copied = profile.parent / "config" / "cron"
    saved_job, too_long = json.loads((copied / "jobs.json").read_text())["jobs"]
    assert too_long["enabled"] is False
    assert too_long["state"]["lastStatus"] == "error"
    assert len(too_long["payload"]["message"]) == 32_001
    saved_action = json.loads((copied / "action.jsonl").read_text())["params"]
    for item in (saved_job, saved_action):
        assert item["enabled"] is False
        assert item["state"] == {"nextRunAtMs": None}
        assert item["schedule"] == job["schedule"]
    assert (cron / "jobs.json").read_text() == original
    assert json.loads((cron / "action.jsonl").read_text()) == action


def test_trigger_grant_preserves_disabled_metadata_and_excludes_copied_deliveries(tmp_path: Path) -> None:
    source, services = fixture(tmp_path)
    registry = json.loads(services.read_text())
    services.write_text(json.dumps({**registry, "triggers": True}))
    root = Path(source["workspaceRoot"]) / "triggers"
    root.mkdir()
    triggers = {"version": 1, "triggers": [{"id": "trg_ABCD2345", "name": "Copied trigger", "enabled": True, "sessionGeneration": "unowned"}]}
    (root / "triggers.json").write_text(json.dumps(triggers))
    for folder in ("inbox", "processing", "failed", "runs"):
        (root / folder).mkdir()
        (root / folder / "fixture.json").write_text("{}")
    profile = create(tmp_path, source, services)
    owner = json.loads(profile.read_text())
    assert owner["services"]["triggers"] is True
    assert "triggers" not in owner["external_owners_disabled"]
    assert {"cron", "delivery", "channels", "write_recovery"}.issubset(owner["external_owners_disabled"])
    private = profile.parent / "config" / "local-triggers"
    assert json.loads((private / "triggers.json").read_text()) == {"version": 1, "triggers": [{"id": "trg_ABCD2345", "name": "Copied trigger", "enabled": False}]}
    for folder in ("inbox", "processing", "failed"):
        assert not (private / folder).exists()
        assert (root / folder / "fixture.json").is_file()
    assert (private / "runs" / "fixture.json").is_file()
    assert json.loads((root / "triggers.json").read_text()) == triggers


def test_subagent_execution_requires_an_explicit_private_profile_grant(tmp_path: Path) -> None:
    source, services = fixture(tmp_path)
    registry = json.loads(services.read_text())
    services.write_text(json.dumps({**registry, "subagents": True}))
    profile = create(tmp_path, source, services)
    owner = json.loads(profile.read_text())
    assert owner["services"]["subagents"] is True
    assert "subagents" not in owner["external_owners_disabled"]
    assert {"cron", "triggers", "delivery", "channels", "write_recovery"}.issubset(owner["external_owners_disabled"])


async def test_subagent_copy_binds_only_the_generation_that_owns_the_original_turn(tmp_path: Path) -> None:
    import time
    from uuid import uuid4

    from nanobot.agent.subagent_sessions import SubagentSessions
    from nanobot.agent.subagent_status import SubagentStatus
    from nanobot.session.display_history import HistoryFact, HistoryKind
    from nanobot.session.manager import SessionManager

    source, services = fixture(tmp_path)
    registry = json.loads(services.read_text())
    services.write_text(json.dumps({**registry, "subagents": True}))
    state = Path(source["stateRoot"])
    manager = SessionManager(Path(source["workspaceRoot"]), sessions_root=state)
    children = SubagentSessions(manager)
    try:
        parent = await manager.state.get("websocket:original")
        parent.add_message("user", "Current copied parent turn", webui_turn_id="canonical-turn")
        await manager.state.prepare_input(parent)
        await manager.state.append_history(parent.key, [
            HistoryFact(HistoryKind.INPUT, {"text": "Input tracked by display history"}, turn_id="display-turn",
                        created_at_ms=int(time.time() * 1000)),
        ], expected_generation=parent.generation)
        another = await manager.state.get("websocket:another")
        another.add_message("user", "Different chat", webui_turn_id="different-chat-turn")
        await manager.state.prepare_input(another)
        def status(turn: str | None) -> SubagentStatus:
            return SubagentStatus(str(uuid4()), "Source child", "Original delegated task", time.monotonic(),
                                  owner=parent.key, state="done", phase="done", origin_turn_id=turn,
                                  completed_at=time.time(), result="Archived result")

        valid = [status("canonical-turn"), status("display-turn")]
        invalid = [status("different-chat-turn"), status(None), status("canonical-turn")]
        invalid[-1].created_at -= 60
        for task in [*valid, *invalid]:
            await children.create(task)
    finally:
        await manager.state.aclose()

    with pytest.warns(UserWarning, match=r"3 copied subagent task\(s\) remain isolated"):
        profile = create(tmp_path, source, services)
    manifest = json.loads(profile.read_text())
    assert len(manifest["projection_notes"]) == 1
    sqlite_path = manager.sessions_dir.relative_to(state) / "sessions.sqlite3"
    with sqlite3.connect(profile.parent / "state" / sqlite_path) as copied:
        def copied_metadata(task: SubagentStatus) -> dict[str, object]:
            raw, = copied.execute("SELECT metadata FROM sessions WHERE key=?", (children.key(task.task_id),)).fetchone()
            return json.loads(raw)

        for task in valid:
            assert copied_metadata(task)["parent_generation"] == parent.generation
        for task in invalid:
            assert "parent_generation" not in copied_metadata(task)
    with sqlite3.connect(state / sqlite_path) as original:
        assert not original.execute("SELECT 1 FROM sessions WHERE json_extract(metadata,'$.parent_generation') IS NOT NULL").fetchone()


@pytest.mark.parametrize(("name", "grant", "synthetic", "reason"), [
    ("msteams", {"host": "127.0.0.1", "validateInboundAuth": "false"}, False, "authenticated ingress"),
    ("msteams", {"host": "127.0.0.1", "validate_inbound_auth": 0}, False, "authenticated ingress"),
    ("mochat", {"baseUrl": "http://127.0.0.1:12345", "socketUrl": "https://synthetic.invalid:12345"}, True, "local fixtures"),
    ("mochat", {"baseUrl": "http://127.0.0.1:12345", "socket_url": "https://synthetic.invalid:12345"}, True, "local fixtures"),
    ("feishu", {"instances": [{"id": "default"}, {"instance_id": " default "}]}, False, "duplicate Feishu"),
    ("feishu", {"instances": [{"instanceId": "assistant-2"}, {}]}, False, "duplicate Feishu"),
])
def test_rejects_ambiguous_or_out_of_scope_channel_grants(tmp_path, name, grant, synthetic, reason):
    _, services = fixture(tmp_path)
    data = json.loads(services.read_text())
    if not synthetic:
        data["providers"][0]["providerBase"] = "https://synthetic.invalid/v1"
    data["channels"] = {name: {"enabled": True, **grant}}
    services.write_text(json.dumps(data))
    with pytest.raises(ValueError, match=reason):
        read_services(services, synthetic=synthetic)


def test_mcp_grants_are_explicit_and_never_imported_from_the_source(tmp_path):
    source, services = fixture(tmp_path)
    config_path = Path(source["configRoot"]) / "config.json"
    config = json.loads(config_path.read_text())
    config["tools"] = {"mcpServers": {"old": {"url": "http://127.0.0.1:9999/mcp", "headers": {"Authorization": "EXCLUDED_MCP_TOKEN"}}}}
    config_path.write_text(json.dumps(config))
    data = json.loads(services.read_text())
    for endpoint in ("https://synthetic.invalid/mcp", "http://127.0.0.1/mcp", "http://127.0.0.1:12345/mcp?private=credential"):
        data["mcp"] = {"fixture": endpoint}
        services.write_text(json.dumps(data))
        with pytest.raises(ValueError, match="MCP|Services"):
            read_services(services, synthetic=True)
    endpoint = "http://127.0.0.1:12345/mcp"
    data["mcp"] = {"fixture": endpoint}
    services.write_text(json.dumps(data))
    profile = create(tmp_path, source, services)
    manifest = json.loads(profile.read_text())
    assert manifest["services"]["mcp"] == {"fixture": endpoint}
    assert "mcp" not in manifest["external_owners_disabled"]
    pilot_config = (profile.parent / "config" / "config.json").read_text()
    assert "EXCLUDED_MCP_TOKEN" not in pilot_config
    assert json.loads(pilot_config)["tools"]["mcpServers"] == {}


def test_cli_app_grants_enable_the_pilot_tool_without_importing_installed_apps(tmp_path):
    source, services = fixture(tmp_path)
    saved = Path(source["configRoot"]) / "cli-apps"
    saved.mkdir()
    (saved / "installed.json").write_text('{"apps":{"old":{"entry_point":"private-app"}}}')
    data = json.loads(services.read_text())
    grant = {"entryPoint": "fixture", "strategy": "npm", "packageFile": "./fixture.tgz"}
    data["cliApps"] = {"cli_fixture": grant, "cli-fixture": grant}
    services.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="Duplicate CLI app plugin identity"):
        read_services(services, synthetic=True)
    data["cliApps"] = {"cli-fixture": grant}
    services.write_text(json.dumps(data))
    profile = create(tmp_path, source, services)
    manifest = json.loads(profile.read_text())
    assert manifest["services"]["cliApps"] == {"cli-fixture": grant}
    assert "cli" not in manifest["external_owners_disabled"]
    config = profile.parent / "config"
    assert json.loads((config / "config.json").read_text())["tools"]["cliApps"]["enable"]
    assert not (config / "cli-apps" / "installed.json").exists()
