"""让 nanobot 通过 stdio 查询临时工作区里的统计快照。"""
import asyncio
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from nanobot.agent.tools.mcp import MCPProvider
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result
from nanobot.config.schema import MCPServerConfig


async def query_metrics(workspace: Path) -> None:
    server = MCPServerConfig(
        type="stdio",
        command=sys.executable,
        args=["-I", str(Path(__file__).resolve().with_name("mcp_server.py"))],
        cwd=str(workspace),
        enabled_tools=["read_metric"],
    )
    registry = ToolRegistry()
    provider = MCPProvider({"metrics": server}, registry)
    name = "mcp_metrics_read_metric"
    try:
        await provider.connect()
        if provider.connected_server_names != {"metrics"}:
            raise RuntimeError("服务未连接，请核对解释器、MCP 依赖和脚本路径")
        if registry.tool_names != [name]:
            raise RuntimeError(f"注册结果不符，实际工具为 {registry.tool_names}")
        print(f"已连接并注册 {name}")

        files = await registry.execute(name, {"metric": "files"})
        lines = await registry.execute(name, {"metric": "lines"})
        if (files, lines) != ("2", "4"):
            raise AssertionError(f"查询结果不符，实际返回 {files!r}、{lines!r}")
        print(f"只读查询得到 {files} 个 Python 文件，共 {lines} 行")

        invalid = await registry.execute(name, {"metric": "bytes"})
        if not is_tool_error_result(invalid) or "Invalid parameters" not in invalid:
            raise AssertionError(f"预期在参数校验时拒绝 bytes，实际返回 {invalid!r}")
        print("参数校验已拒绝 bytes")
    finally:
        await provider.aclose()
    if registry.has(name) or provider.connected_server_names:
        raise AssertionError("连接或工具没有释放")


def main() -> None:
    with TemporaryDirectory() as directory:
        workspace = Path(directory)
        snapshot = workspace / "stats.json"
        sample = json.dumps({"files": 2, "lines": 4}).encode("utf-8")
        snapshot.write_bytes(sample)
        asyncio.run(query_metrics(workspace))
        if snapshot.read_bytes() != sample:
            raise AssertionError("查询修改了快照")
    print("快照内容未变，服务连接已关闭，工具已注销")
