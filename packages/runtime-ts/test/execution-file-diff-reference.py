"""Real bounded source file-edit line alignment and unified rendering."""
import json
import sys

from nanobot.utils.file_edit_events import FileDiff, build_unified_diff_payload

cases = json.load(sys.stdin)
results = []
for case in cases:
    diff = FileDiff.from_text(case["before"], case["after"])
    results.append({"added": diff.added, "deleted": diff.deleted, "diff": build_unified_diff_payload(case["before"], case["after"], fromfile="controlled.txt", tofile="controlled.txt", diff=diff)})
print(json.dumps(results))
