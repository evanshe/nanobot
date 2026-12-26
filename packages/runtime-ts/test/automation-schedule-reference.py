"""Real ordinary automation DTO validation and next-date metadata, without a scheduler."""
import json
import sys
from unittest.mock import patch

from nanobot.cron.service import _compute_next_run
from nanobot.cron.types import CronSchedule
from nanobot.webui.automation_routes import (
    _parse_automation_schedule,
    _validate_automation_schedule,
)

args = json.load(sys.stdin)
out = []
with patch("nanobot.webui.automation_routes.time.time", return_value=args["now"] / 1000):
    for value in args["values"]:
        parsed = _parse_automation_schedule(value)
        if isinstance(parsed, str):
            out.append({"error": parsed})
        else:
            error = _validate_automation_schedule(parsed)
            out.append({"error": error, "next": _compute_next_run(parsed, args["now"])})
    dates = [_compute_next_run(CronSchedule(**value), args["now"]) for value in args["dates"]]
print(json.dumps({"outcomes": out, "dates": dates}))
