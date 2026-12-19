"""Read the actual Python MCP catalog on an explicitly isolated synthetic config."""
import json
import sys
from pathlib import Path

from nanobot.webui.mcp_presets_api import mcp_presets_payload

args = json.load(sys.stdin)
print(json.dumps(mcp_presets_payload(config_path=Path(args["path"]))))
