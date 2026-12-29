import json
import os
import subprocess
import sys
from contextlib import ExitStack, contextmanager
from uuid import uuid4

import pytest

from nanobot.data_access import (
    DataStartupGrant,
    data_access,
    profile_data_access,
    profile_data_paths,
    runtime_owner,
)
from nanobot.installation_lock import InstallationBusyError

_CHILD = """
import json, os, sys
from nanobot.data_access import DataStartupGrant, data_access
sys.prefix = sys.argv[1]
grant = DataStartupGrant(**json.loads(os.environ['TEST_DATA_GRANT'])) if 'TEST_DATA_GRANT' in os.environ else None
with data_access(sys.argv[4:], updating=sys.argv[2] == 'update', job_id=sys.argv[3] or None, grant=grant,
                 runtime=os.environ['TEST_DATA_RUNTIME']) as lease:
    if sys.argv[3] and sys.argv[2] == 'update':
        lease.reserve()
    print('ready', flush=True)
    sys.stdin.read(1)
"""


@pytest.fixture
def private_home(tmp_path, monkeypatch):
    home = tmp_path / "private home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    return home


@contextmanager
def process_access(environment, paths, *, updating=False, job_id=None, grant=None, runtime="python"):
    env = os.environ.copy()
    env["TEST_DATA_RUNTIME"] = runtime
    if grant is not None:
        env["TEST_DATA_GRANT"] = json.dumps({"job_id": grant.job_id, "participant": grant.participant, "token": grant.token})
    process = subprocess.Popen(
        [sys.executable, "-c", _CHILD, str(environment), "update" if updating else "runtime", job_id or "", *map(str, paths)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env,
    )
    try:
        assert process.stdout.readline().strip() == "ready", process.stderr.read()
        yield process
    finally:
        if process.poll() is None:
            process.stdin.write("x")
            process.stdin.flush()
        process.communicate(timeout=10)


def crash_process(process):
    # Windows venv python.exe redirects to a child interpreter. Killing only
    # that launcher leaves the actual lease holder alive until stdin closes.
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                       check=True, capture_output=True, timeout=10)
    else:
        process.kill()
    process.wait(timeout=10)


def test_shared_data_blocks_update_across_installations_until_last_writer_exits(private_home, tmp_path):
    store = tmp_path / "shared sessions"
    with process_access(tmp_path / "first environment", [store]) as first:
        with process_access(tmp_path / "second environment", [store]):
            with data_access([store]):
                pass
            crash_process(first)
            with pytest.raises(InstallationBusyError, match="data is in use"):
                with data_access([store], updating=True):
                    pytest.fail("The other installation's writer was ignored")
        with data_access([store], updating=True):
            pass


def test_managed_owner_survives_coordinator_exit_and_excludes_overlapping_processes(private_home, tmp_path):
    store = tmp_path / "sessions"
    store.mkdir()
    job_id = str(uuid4())
    participant = "1" * 64
    with data_access([store], updating=True, job_id=job_id) as lease:
        lease.reserve()
        lease.stage_runtime_owner("python", "typescript")
        with pytest.raises(ValueError, match="must commit an owner"):
            lease.release_reservation()

    assert runtime_owner([store]).job_id == job_id
    with pytest.raises(InstallationBusyError, match="reserved"):
        with data_access([store / "chat.jsonl"]):
            pytest.fail("A writer entered the reserved profile")
    with data_access([store], job_id=job_id) as lease:
        grant = lease.grant_startup(participant, [store])
        with pytest.raises(InstallationBusyError, match="owned by the typescript"):
            with data_access([store], grant=grant):
                pytest.fail("The source engine entered with the candidate's grant")
        with process_access(tmp_path / "other environment", [store], grant=grant, runtime="typescript"):
            with pytest.raises(ValueError, match="does not match this handoff"):
                lease.commit_runtime_owner("python")
            lease.commit_runtime_owner("typescript")
            lease.release_reservation()
            for overlap in (store, store / "chat.jsonl", store.parent):
                with pytest.raises(InstallationBusyError, match="exclusive claim"):
                    with data_access([overlap], runtime="typescript"):
                        pytest.fail("A second writer entered an overlapping scope")
            with data_access([tmp_path / "separate"]):
                pass

    assert runtime_owner([store]).active == "typescript"
    with pytest.raises(InstallationBusyError, match="owned by the typescript"):
        with data_access([store]):
            pytest.fail("The original engine entered a committed TypeScript profile")
    with data_access([store], runtime="typescript"):
        pass


def test_python_commands_and_sdk_refuse_reserved_data_before_initialization(private_home, tmp_path):
    profile = tmp_path / "profile"
    profile.mkdir()
    workspace = profile / "workspace"
    config = profile / "config.json"
    original = json.dumps({"agents": {"defaults": {"workspace": str(workspace)}}})
    config.write_text(original, encoding="utf-8")
    job_id = str(uuid4())
    with data_access([profile], updating=True, job_id=job_id) as lease:
        lease.reserve()
        lease.stage_runtime_owner("python", "typescript")

    cli = [sys.executable, "-m", "nanobot", "--home", str(profile)]
    for command in (
        [*cli, "onboard", "--refresh", "--config", str(config)],
        [*cli, "trigger", "test-id", "message", "--config", str(config)],
        [*cli, "gateway", "--runtime", "python", "--foreground", "--config", str(config)],
        [sys.executable, "-c", "import sys; from nanobot import Nanobot; Nanobot.from_config(sys.argv[1])",
         str(config)],
    ):
        result = subprocess.run(command, capture_output=True, text=True, timeout=20)
        assert result.returncode != 0, result.stdout
        assert "reserved by an unfinished update" in result.stderr, result.stderr
        assert config.read_text(encoding="utf-8") == original
        assert not workspace.exists() and not (profile / "sessions").exists()


@pytest.mark.skipif(sys.platform != "linux", reason="shared cutover is currently Linux-only")
def test_overlapping_cutover_never_records_a_reservation(private_home, tmp_path):
    from nanobot.runtime_cutover import CutoverProfile, begin_cutover, inspect_cutover

    parent = CutoverProfile.select(tmp_path / "parent")
    child = parent.home / "nested"
    job_id = str(uuid4())
    with data_access(parent.roots, updating=True, job_id=job_id) as lease:
        lease.reserve()
        lease.stage_runtime_owner("python", "typescript")
    with data_access(parent.roots, job_id=job_id) as lease:
        grant = lease.grant_startup("1" * 64, parent.roots)
        with process_access(tmp_path / "runtime", parent.roots, grant=grant, runtime="typescript"):
            lease.commit_runtime_owner("typescript")
            lease.release_reservation()

    with pytest.raises(ValueError, match="overlap a different managed runtime profile"):
        begin_cutover(child, "typescript", 18790)
    assert inspect_cutover(child)["job"] is None
    with process_access(tmp_path / "runtime", parent.roots, runtime="typescript"):
        pass
    with data_access([tmp_path / "separate"], updating=True):
        pass


@pytest.mark.skipif(sys.platform != "linux", reason="shared cutover is currently Linux-only")
@pytest.mark.parametrize("display", [False, True])
def test_shared_cutover_refuses_unsafe_json_before_reserving(private_home, tmp_path, display):
    import sqlite3
    from contextlib import closing

    from nanobot.runtime_cutover import CutoverProfile, begin_cutover, inspect_cutover
    from nanobot.session.display_history import HistoryFact, HistoryKind
    from nanobot.session.manager import SessionManager

    profile = CutoverProfile.select(tmp_path / "instance")
    for path in (profile.home, profile.config.parent, profile.workspace, profile.sessions):
        path.mkdir(mode=0o700)
    profile.config.write_text(json.dumps({
        "agents": {"defaults": {"workspace": str(profile.workspace), "model": "fixture-model", "provider": "openai",
                                "dream": {"enabled": False}, "langfuseEnabled": False, "sessionTtlMinutes": 0}},
        "gateway": {"host": "127.0.0.1", "heartbeat": {"enabled": False}},
        "providers": {"openai": {"apiBase": "http://127.0.0.1:18801/v1", "apiKey": "fixture-key"}},
        "channels": {"websocket": {"enabled": True, "host": "127.0.0.1", "port": 18802, "path": "/ws",
                                   "tokenIssueSecret": "fixture-secret", "websocketRequiresToken": True}},
        "tools": {"cliApps": {"enable": False}},
        "transcription": {"enabled": False},
    }))
    profile.config.chmod(0o600)
    manager = SessionManager(profile.workspace, sessions_root=profile.sessions)
    session = manager.get_or_create("websocket:large")
    value = 12_345_678_901_234_567_891
    session.add_message("user", "synthetic current data", fixture=value if not display else 12)
    manager.save(session)
    if display:
        manager.append_history(session.key, [HistoryFact(HistoryKind.INPUT, {"text": "synthetic", "fixture": value})])

    with pytest.raises(ValueError, match="number outside the TypeScript safe range"):
        begin_cutover(profile.home, "typescript", 18803)
    assert inspect_cutover(profile.home)["job"] is None
    with data_access(profile.roots):
        if display:
            with closing(sqlite3.connect(profile.session_database.as_uri() + "?mode=ro", uri=True)) as db:
                assert json.loads(db.execute("SELECT record FROM history_entries").fetchone()[0])["content"]["fixture"] == value
        else:
            assert manager.get_or_create(session.key).messages[-1]["fixture"] == value


@pytest.mark.parametrize("held_parent", [False, True])
def test_overlapping_roots_block_but_siblings_remain_usable(private_home, tmp_path, held_parent):
    parent = tmp_path / "sessions"
    child = parent / "chat.jsonl"
    held, requested = (parent, child) if held_parent else (child, parent)
    with process_access(tmp_path / "another environment", [held], updating=True):
        with pytest.raises(InstallationBusyError):
            with data_access([requested]):
                pytest.fail("An ancestor/descendant path bypassed maintenance")
        with data_access([tmp_path / "separate sessions"]):
            pass


def test_alias_and_partial_acquisition_do_not_bypass_or_leak_leases(private_home, tmp_path):
    store, available = tmp_path / "z-store", tmp_path / "a-store"
    store.mkdir()
    alias = tmp_path / "alias"
    try:
        alias.symlink_to(store, target_is_directory=True)
    except OSError:
        pytest.skip("Directory symlinks are not enabled for this account")
    with process_access(tmp_path / "other environment", [alias]) as writer:
        with pytest.raises(InstallationBusyError):
            with data_access([available, store], updating=True):
                pytest.fail("A symlink alias bypassed the writer lease")
        with data_access([available]):
            pass
        crash_process(writer)
        with data_access([store], updating=True):
            pass


def test_job_reservation_survives_process_exit_until_same_scope_is_recovered(private_home, tmp_path):
    store, sibling = tmp_path / "sessions", tmp_path / "unrelated sessions"
    job_id = str(uuid4())
    with process_access(tmp_path / "update environment", [store], updating=True, job_id=job_id) as worker:
        crash_process(worker)
    for path in (store, store / "chat.jsonl", store.parent):
        with pytest.raises(InstallationBusyError, match="reserved"):
            with data_access([path]):
                pytest.fail("A runtime entered an interrupted maintenance scope")
    with data_access([sibling]):
        pass
    with pytest.raises(InstallationBusyError, match="unfinished update"):
        with data_access([store], updating=True, job_id=str(uuid4())):
            pytest.fail("Another job took over the interrupted update")
    with pytest.raises(InstallationBusyError, match="unfinished update"):
        with data_access([sibling], updating=True, job_id=job_id):
            pytest.fail("The same ID changed the approved data scope")
    with data_access([store], updating=True, job_id=job_id) as recovered:
        recovered.release_reservation()
    with data_access([store]):
        pass


@pytest.mark.parametrize("legacy", [False, True])
def test_profile_handoff_keeps_delivery_leased_without_expanding_old_grant(private_home, tmp_path, legacy):
    selectors = dict(home=private_home, data_dir=tmp_path / "data",
                     config=tmp_path / "data/config.json", workspace=tmp_path / "workspace")
    delivery = selectors["data_dir"] / "delivery"
    scope = tuple(path for path in profile_data_paths(**selectors) if not legacy or path != delivery)
    job_id, participant = str(uuid4()), "a" * 64
    with data_access(scope, updating=True, job_id=job_id) as owner:
        owner.reserve()
    with ExitStack() as runtime:
        with data_access(scope, job_id=job_id) as owner:
            grant = owner.grant_startup(participant, scope)
            runtime.enter_context(profile_data_access(**selectors, grant=grant))
            saved = json.loads(owner.reservation_path.read_text())
            assert saved["grants"][participant]["roots"] == sorted(str(path.resolve()).casefold() for path in scope)
            assert not delivery.exists()
            owner.release_reservation()
        with pytest.raises(InstallationBusyError, match="data is in use"):
            with data_access((delivery,), updating=True):
                pytest.fail("A delivery store writer escaped the runtime lease")
    with data_access((delivery,), updating=True):
        pass


def test_profile_handoff_cannot_defer_an_existing_store(private_home, tmp_path):
    selectors = dict(home=private_home, data_dir=tmp_path / "data",
                     config=tmp_path / "data/config.json", workspace=tmp_path / "workspace")
    scope = tuple(path for path in profile_data_paths(**selectors)
                  if path not in {selectors["data_dir"] / "delivery", selectors["data_dir"] / "auth"})
    job_id = str(uuid4())
    with data_access(scope, updating=True, job_id=job_id) as owner:
        owner.reserve()
    with data_access(scope, job_id=job_id) as handoff:
        with pytest.raises(ValueError, match="exceeds the reviewed data scope"):
            handoff.grant_profile_startup("a" * 64, **selectors)


def test_verified_handoff_admits_only_granted_scope_until_explicit_completion(private_home, tmp_path):
    store = tmp_path / "sessions"
    runtime_scope = [store / "profile"]
    job_id, participant = str(uuid4()), "a" * 64
    with data_access([store], updating=True, job_id=job_id) as owner:
        owner.reserve()
    with data_access([store], job_id=job_id) as handoff:
        grant = handoff.grant_startup(participant, runtime_scope)
        assert grant.token not in handoff.reservation_path.read_text()
        assert grant.token not in repr(grant)
        with pytest.raises(ValueError, match="exceeds"):
            handoff.grant_startup("b" * 64, [store.parent])
        with pytest.raises(InstallationBusyError, match="scope"):
            with data_access([store], grant=grant):
                pytest.fail("A participant expanded its allowed data roots")
        invalid = DataStartupGrant(job_id, participant, "0" * 64)
        with pytest.raises(InstallationBusyError, match="scope"):
            with data_access(runtime_scope, grant=invalid):
                pytest.fail("A job ID and participant name bypassed the grant")
        with process_access(tmp_path / "target environment", runtime_scope, grant=grant):
            with pytest.raises(InstallationBusyError):
                with data_access(runtime_scope, grant=grant):
                    pytest.fail("Two processes claimed one startup participant")
            with pytest.raises(InstallationBusyError, match="still running"):
                handoff.grant_startup(participant, runtime_scope)
            with pytest.raises(InstallationBusyError, match="reserved"):
                with data_access(runtime_scope):
                    pytest.fail("An ordinary startup entered maintenance")
            handoff.release_reservation()
            with data_access(runtime_scope):
                pass
    with pytest.raises(InstallationBusyError, match="no longer reserved"):
        with data_access(runtime_scope, grant=grant):
            pytest.fail("A completed startup grant was replayed")


def test_crashed_handoff_keeps_fence_and_child_lease_until_recovery(private_home, tmp_path):
    store = tmp_path / "sessions"
    job_id, participant = str(uuid4()), "c" * 64
    with data_access([store], updating=True, job_id=job_id) as owner:
        owner.reserve()
    coordinator = subprocess.Popen([
        sys.executable, "-c", """
import json, sys
from dataclasses import asdict
from nanobot.data_access import data_access
with data_access([sys.argv[1]], job_id=sys.argv[2]) as handoff:
    grant = handoff.grant_startup(sys.argv[3], [sys.argv[1]])
    print(json.dumps(asdict(grant)), flush=True)
    sys.stdin.read(1)
""", str(store), job_id, participant,
    ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        encoded = coordinator.stdout.readline()
        assert encoded, coordinator.stderr.read()
        grant = DataStartupGrant(**json.loads(encoded))
        with process_access(tmp_path / "target environment", [store], grant=grant) as child:
            crash_process(coordinator)
            with pytest.raises(InstallationBusyError):
                with data_access([store], updating=True, job_id=job_id):
                    pytest.fail("Repair raced an orphan startup still using data")
            with pytest.raises(InstallationBusyError, match="reserved"):
                with data_access([store]):
                    pytest.fail("Coordinator exit incorrectly lifted maintenance")
            crash_process(child)
    finally:
        if coordinator.poll() is None:
            crash_process(coordinator)
        coordinator.communicate(timeout=10)
    with data_access([store], job_id=job_id) as recovered:
        replacement = recovered.grant_startup(participant, [store])
        with pytest.raises(InstallationBusyError, match="scope"):
            with data_access([store], grant=grant):
                pytest.fail("An obsolete grant survived explicit reauthorization")
        with data_access([store], grant=replacement) as startup:
            with pytest.raises(ValueError, match="Only an update job"):
                startup.release_reservation()
            with pytest.raises(ValueError, match="Only an update job"):
                startup.reserve()
    with data_access([store], updating=True, job_id=job_id) as repair:
        repair.reserve()
    with pytest.raises(InstallationBusyError, match="scope"):
        with data_access([store], grant=replacement):
            pytest.fail("A grant from before repair authorized a new startup")
    with data_access([store], updating=True, job_id=job_id) as repair:
        repair.release_reservation()
