"""Normalize only synthetic sidebar input through the public Python owner."""
import json
import sys

from nanobot.webui.sidebar_state import normalize_webui_sidebar_state

print(json.dumps(normalize_webui_sidebar_state(json.load(sys.stdin))))
