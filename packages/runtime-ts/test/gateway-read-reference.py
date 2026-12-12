"""Read only synthetic TS-created history through the real Python projection."""
import json
import sqlite3
import sys
from pathlib import Path

from nanobot.session.display_history import HistoryReader
from nanobot.webui.transcript import build_webui_thread_response

args = json.load(sys.stdin)
path = Path(args["database"])
with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
    db.row_factory = sqlite3.Row
    reader = HistoryReader(db, args["key"], path)
    result = build_webui_thread_response(
        args["key"], history=reader, limit=args.get("limit"),
        before=args.get("before"), after=args.get("after"),
        include_model_requests=True,
    )
print(json.dumps(result))
