"""Project synthetic session-owned context using the actual Python owner."""
import json
import sys

from nanobot.session.manager import Session
from nanobot.webui.session_context import session_context_payload

args = json.load(sys.stdin)
session = Session(key=args["key"], messages=args["messages"], metadata=args["metadata"], last_consolidated=args["lastArchived"])
print(json.dumps(session_context_payload(session)))
