"""Actual scoped settings mutations on explicit synthetic config, with no accounts/network."""
import json
import os
import sqlite3
import sys
from pathlib import Path
from unittest.mock import patch

from nanobot.webui import settings_api
from nanobot.webui.settings_contracts import MutationParams, WebUISettingsError

args = json.load(sys.stdin)
with patch.dict(os.environ, args["environment"], clear=True), patch("nanobot.webui.settings_system.COMMIT", args["commit"]), patch("nanobot.webui.settings_system.sandbox_settings_status", return_value=None), patch("nanobot.webui.settings_capabilities.read_webui_default_access_mode", return_value="default"), patch.object(settings_api, "__version__", "0.4.2"), patch.object(settings_api, "_oauth_provider_status", return_value={"configured": False, "account": None, "expires_at": None, "login_supported": False}):
    try:
        handler = {"create": settings_api.create_provider_settings, "update": settings_api.update_provider_settings, "migrate": settings_api.migrate_model_configurations, "model-update": settings_api.update_model_configuration, "model-create": settings_api.create_model_configuration, "model-delete": settings_api.delete_model_configuration, "model-order": settings_api.update_model_call_order, "agent-update": settings_api.update_agent_settings}[args["action"]]
        extra = {}
        store = None
        if args["action"] == "model-update" and args.get("database_directory"):
            from nanobot.session.sqlite_store import SqliteSessionStore

            store = SqliteSessionStore(Path(args["database_directory"]))
            store.initialize(Path(args["workspace"]))
            extra["rename_model_preset"] = lambda old, new: len(store.rename_model_preset(old, new))
        value = handler(MutationParams(args["payload"]), config_path=Path(args["path"]), **extra)
        value.pop("environment")
        value["advanced"].pop("exec_sandbox_status")
        for flag in ("model_api_resolution_supported", "provider_api_configuration_supported", "model_request_overrides_supported"):
            value[flag] = False
        value["image_generation"]["request_overrides_supported"] = False
        value["runtime_capabilities"] = {"can_restart_engine": False, "can_open_logs": False, "can_export_diagnostics": False}
        result = {"status": 200, "value": value}
        if store is not None:
            with sqlite3.connect(store.path) as db:
                result["references"] = [{"key": key, "metadata": json.loads(metadata)} for key, metadata in db.execute("SELECT key,metadata FROM sessions ORDER BY key")]
        print(json.dumps(result))
    except WebUISettingsError as error:
        print(json.dumps({"status": error.status, "message": str(error)}))
