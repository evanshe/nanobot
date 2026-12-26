"""Actual source authorized write targets, snapshots and complete edit-event payloads."""
import asyncio
import json
import sys
from pathlib import Path

from nanobot.agent.tools.filesystem import WriteFileTool
from nanobot.utils.file_edit_events import (
    build_file_edit_end_event,
    build_file_edit_error_event,
    build_file_edit_start_event,
    prepare_file_edit_trackers,
)


async def main():
    request = json.load(sys.stdin)
    root = Path(request["root"])
    tool = WriteFileTool(workspace=root, allowed_dir=root, restrict_to_workspace=True)
    results = []
    for case in request["cases"]:
        path = Path(case["path"])
        if case["before"] is None:
            path.unlink(missing_ok=True)
        else:
            path.write_bytes(bytes.fromhex(case["hex"]) if "hex" in case else case["before"].encode())
        params = {"path": str(path), "content": case["after"]}
        trackers = prepare_file_edit_trackers(call_id="controlled-call", tool_name="write_file", tool=tool, workspace=root, params=params)
        events = [build_file_edit_start_event(tracker) for tracker in trackers]
        if "error" in case:
            events.extend(build_file_edit_error_event(tracker, case["error"]) for tracker in trackers)
        else:
            await tool.execute(**params)
            events.extend(build_file_edit_end_event(tracker) for tracker in trackers)
        results.append(events)
    print(json.dumps(results))


asyncio.run(main())
