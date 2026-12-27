"""Synthetic fixture for stdio tools, resources, prompts and plugin sandbox receipts."""

import json
import os
import sys
import threading
import time
from pathlib import Path


def main() -> None:
    expected_private = Path(sys.argv[1])
    assert not expected_private.exists()
    data_path = os.getenv("PLUGIN_DATA")
    if data_path:
        (Path(data_path) / "startup").write_text("isolated plugin")
    if not data_path:
        def stop_on_marker() -> None:
            while not Path("stop-fixture").is_file():
                time.sleep(0.05)
            os._exit(0)

        threading.Thread(target=stop_on_marker, daemon=True).start()
    for line in sys.stdin:
        frame = json.loads(line)
        method = frame["method"]
        if "id" not in frame:
            continue
        if method == "initialize":
            result = {
                "protocolVersion": "2025-03-26",
                "capabilities": {"tools": {}, "resources": {}, "prompts": {}},
                "serverInfo": {"name": "local-extension", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [{"name": "echo", "inputSchema": {
                "type": "object", "properties": {}, "additionalProperties": False,
            }}]}
        elif method == "resources/list":
            result = {"resources": [{"name": "note", "uri": "fixture://note"}]}
        elif method == "resources/read":
            assert frame["params"] == {"uri": "fixture://note"}
            result = {"contents": [{"uri": "fixture://note", "text": "Local resource receipt"}]}
        elif method == "prompts/list":
            result = {"prompts": [{"name": "reply", "arguments": [{"name": "word", "required": True}]}]}
        elif method == "prompts/get":
            assert frame["params"] == {"name": "reply", "arguments": {"word": "fixture"}}
            result = {"messages": [{"role": "user", "content": {"type": "text", "text": "Local prompt receipt"}}]}
        elif method == "tools/call":
            assert frame["params"] == {"name": "echo", "arguments": {}}
            result = {"content": [{"type": "text", "text": "Local stdio tool receipt"}]}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)


if __name__ == "__main__":
    main()
