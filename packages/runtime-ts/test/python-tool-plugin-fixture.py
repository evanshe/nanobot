"""A synthetic installed distribution's nanobot.tools component."""

from nanobot.agent.tools.base import Tool


class FixtureEntryPointTool(Tool):
    name = "fixture_entrypoint"
    description = "Return a synthetic success or a legacy-format tool failure."
    parameters = {
        "type": "object",
        "properties": {"mode": {"type": "string", "enum": ["success", "failure"]}},
        "required": ["mode"],
        "additionalProperties": False,
    }

    async def execute(self, **kwargs: object) -> str:
        if kwargs["mode"] == "failure":
            return "Error: synthetic entry-point failure"
        return "Synthetic entry-point success"
