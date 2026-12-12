"""Real FastMCP server for isolated TS transport/schema integration."""
import asyncio
import json
import sys
from pathlib import Path
from typing import Annotated

from mcp.server.fastmcp import FastMCP
from pydantic import Field

server = FastMCP("synthetic-runtime-test")
log = Path(sys.argv[1])


@server.tool()
def amount(value: Annotated[float, Field(multiple_of=0.01)], name: Annotated[str, Field(pattern=r"^\p{L}+$")]) -> str:
    with log.open("a") as stream:
        stream.write(json.dumps({"amount": value, "name": name}) + "\n")
    return f"accepted {value} {name}"


@server.tool()
async def slow() -> str:
    try:
        await asyncio.sleep(30)
        return "unexpected completion"
    finally:
        with log.open("a") as stream:
            stream.write('"slow settled"\n')


@server.tool(name="tool-" + "very-long-name-" * 8)
def long_name(value: str) -> str:
    return f"long name accepted: {value}"


server.run(transport="stdio")
