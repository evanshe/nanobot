"""The same-version installed launcher's real health/identity client, using only localhost."""
import json
import sys

from nanobot.gateway.runtime import GatewayHealthIdentity, _gateway_health_ready

args = json.load(sys.stdin)
assert args["host"] in {"127.0.0.1", "::1"}
print(json.dumps({"ready": _gateway_health_ready(args["host"], args["port"], expected=GatewayHealthIdentity(**args["identity"]), maintenance=False)}))
