"""第十五课的独立子进程。标准输出留给 MCP 协议。"""
import json
from pathlib import Path
from typing import Literal

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

server = FastMCP("metrics", log_level="WARNING")


@server.tool(annotations=ToolAnnotations(readOnlyHint=True))
def read_metric(metric: Literal["files", "lines"]) -> str:
    """从本课统计快照中查询 Python 文件数或物理行数。"""
    snapshot = Path("stats.json").read_text(encoding="utf-8")
    return str(json.loads(snapshot)[metric])


if __name__ == "__main__":
    server.run(transport="stdio")
