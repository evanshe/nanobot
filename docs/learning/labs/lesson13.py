"""第十三课：把固定工作区的计数函数放入真实工具注册表。"""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from nanobot.agent.tools.base import Tool, ToolResult
from nanobot.agent.tools.registry import ToolRegistry, is_tool_error_result

from .lesson12 import count_python


class CountPythonTool(Tool):
    def __init__(self, root: Path) -> None:
        self.root = root

    @property
    def name(self) -> str:
        return "count_python"

    @property
    def description(self) -> str:
        return "统计已绑定工作区中的 Python 文件数和物理行数。"

    @property
    def parameters(self) -> dict[str, Any]:
        return {"type": "object", "properties": {}, "additionalProperties": False}

    @property
    def read_only(self) -> bool:
        return True

    async def execute(self, **kwargs: Any) -> ToolResult:
        try:
            counts = await asyncio.to_thread(count_python, self.root)
        except OSError:
            return ToolResult.error("无法读取工作区", error_code="workspace_read")
        return ToolResult(json.dumps(counts))


def build_registry(root: Path) -> ToolRegistry:
    registry = ToolRegistry()
    registry.register(CountPythonTool(root))
    return registry


async def exercise(root: Path) -> None:
    registry = build_registry(root)
    definitions = registry.get_definitions()
    assert len(definitions) == 1
    definition = definitions[0]["function"]
    assert definition["name"] == "count_python"
    assert definition["parameters"]["additionalProperties"] is False
    print("已注册工具", definition["name"])

    result = await registry.execute("count_python", {})
    assert not is_tool_error_result(result), result
    counts = json.loads(result)
    assert counts == {"files": 2, "lines": 3}, counts
    print(f"统计成功，共 {counts['files']} 个 Python 文件，{counts['lines']} 行")


def main() -> None:
    with TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "one.py").write_text("x = 1\n", encoding="utf-8")
        (root / "two.py").write_text("# 注释\ny = 2\n", encoding="utf-8")
        (root / "notes.txt").write_text("不参与统计", encoding="utf-8")
        asyncio.run(exercise(root))
