"""Actual source feature/configuration and owning-installation metadata on synthetic roots."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

from nanobot.channels.linear.state import LinearInstallation, LinearStateStore
from nanobot.cli.typescript_installation import inspect_typescript_installation
from nanobot.config.loader import set_config_path
from nanobot.webui.nanobot_features_api import nanobot_features_payload
from nanobot.webui.settings_system import SystemSettingsHandler

args = json.load(sys.stdin)
path = Path(args["path"])
set_config_path(path)
catalog = json.loads((Path(__file__).parents[1] / "src/gateway/feature-catalog.json").read_text())
installation = inspect_typescript_installation({item["row"]["name"]: item["dependencies"] for item in catalog})
if args.get("seed_state"):
    root = path.parent
    (root / "weixin").mkdir(exist_ok=True)
    (root / "weixin/account.json").write_text(json.dumps({"token": "SYNTHETIC_PRIVATE_FEATURE_TOKEN"}))
    (root / "whatsapp-auth").mkdir(exist_ok=True)
    (root / "whatsapp-auth/neonize.db").write_bytes(b"SYNTHETIC_PRIVATE_FEATURE_DATABASE")
    store = LinearStateStore(root / "linear/state.sqlite3")
    store.save_installation(LinearInstallation("synthetic-org", "synthetic-client", "synthetic-user", "SYNTHETIC_FEATURE_ACCESS", "SYNTHETIC_FEATURE_REFRESH", 0))
payload = nanobot_features_payload(config_path=path)
handler = SystemSettingsHandler.__new__(SystemSettingsHandler)
handler._pending_channel_restarts = set()
operations = SimpleNamespace(channel_runtime_status=(lambda: args["runtime"]) if "runtime" in args else None)
payload = handler._with_channel_runtime_status(payload, operations)
print(json.dumps({"installation": installation, "payload": payload}))
