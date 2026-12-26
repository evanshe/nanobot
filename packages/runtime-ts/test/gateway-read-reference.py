"""Read only synthetic TS-created history through the real Python projection."""
import json
import sqlite3
import sys
from pathlib import Path

from nanobot.session.display_history import HistoryReader
from nanobot.webui.transcript import build_webui_thread_response, build_webui_trace_detail_response

args = json.load(sys.stdin)
path = Path(args["database"])
with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
    db.row_factory = sqlite3.Row
    reader = HistoryReader(db, args["key"], path)
    if "trace_ref" in args:
        result = build_webui_trace_detail_response(args["key"], args["trace_ref"], history=reader)
    else:
        result = build_webui_thread_response(
            args["key"], history=reader, limit=args.get("limit"),
            before=args.get("before"), after=args.get("after"),
            include_model_requests=args.get("include_model_requests", True),
            active_turn_id=args.get("active_turn_id"), active_turn_started_at=args.get("active_turn_started_at"),
            session_messages=[json.loads(row["record"]) for row in db.execute("SELECT record FROM messages WHERE session_key=? ORDER BY position", [args["key"]])],
        )
print(json.dumps(result))
