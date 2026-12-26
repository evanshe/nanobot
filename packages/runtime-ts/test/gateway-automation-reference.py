"""Compare administration against real Python owners with isolated records and no task runner."""
import asyncio
import json
import sys
from pathlib import Path
from unittest.mock import patch

from websockets.datastructures import Headers
from websockets.http11 import Request

from nanobot.cron.binding import binding_revision
from nanobot.cron.service import CronService
from nanobot.session.manager import SessionManager
from nanobot.triggers.local_store import LocalTriggerStore
from nanobot.webui.automation_routes import WebUIAutomationRoutes
from nanobot.webui.settings_contracts import MutationParams
from nanobot.webui.workspaces import WebUIWorkspaceController


async def main():
    args = json.load(sys.stdin)
    root = Path(args["root"])
    workspace = root / "workspace"
    manager = SessionManager(workspace)
    for value in args["sessions"]:
        session = manager.get_or_create(value["key"])
        session.metadata.update(value.get("metadata", {}))
        for message in value.get("messages", []):
            session.add_message(message["role"], message["content"], **{k: v for k, v in message.items() if k not in {"role", "content"}})
        manager.save(session)
    cron = CronService(root / "config" / "cron" / "jobs.json")
    triggers = LocalTriggerStore(workspace)
    routes = WebUIAutomationRoutes(session_manager=manager, workspaces=WebUIWorkspaceController(session_manager=manager, default_workspace=workspace, default_restrict_to_workspace=True), cron_service=cron, local_trigger_store=triggers, cron_pending_job_ids=None, local_trigger_pending_ids=None, channel_runtime_status=None)
    out = []
    with patch("nanobot.cron.service._now_ms", return_value=args["now"]), patch("nanobot.triggers.local_store._now_ms", return_value=args["now"]), patch("nanobot.webui.automation_routes.time.time", return_value=args["now"] / 1000):
        out.append(routes._automations_payload())
        if args.get("running"):
            await cron.start()
        for operation in args["operations"]:
            values = operation["payload"].get("values")
            if isinstance(values, dict) and values.get("revision") == "@current":
                values["revision"] = binding_revision(cron.get_job(operation["payload"]["id"]))
            result = await routes.mutate(MutationParams(operation["payload"]), operation["action"].replace("_", "-"))
            out.append({"status": result.status_code, "result": result.result, "message": result.message})
        for query in args.get("queries", []):
            response = await routes.dispatch_read(Request(query, Headers()), query.split("?", 1)[0], lambda _: True)
            out.append({"status": response.status_code, "body": json.loads(response.body)})
        for key in args.get("session_keys", []):
            out.append(routes.session_payload(key))
    cron.stop()
    print(json.dumps(out))


asyncio.run(main())
