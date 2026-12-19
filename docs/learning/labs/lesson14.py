"""第十四课：用可重复的输入区分空结果、权限拒绝和正常统计。"""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from nanobot.agent.tools.registry import is_tool_error_result
from nanobot.execution.files import exclude_file_paths

from . import lesson13


async def exercise(root: Path) -> None:
    registry = lesson13.build_registry(root)
    empty = await registry.execute("count_python", {})
    assert not is_tool_error_result(empty)
    assert json.loads(empty) == {"files": 0, "lines": 0}
    print("空目录通过，0 个文件，0 行")

    (root / "a.py").write_text("x = 1\n", encoding="utf-8")
    (root / "b.py").write_text("y = 2\nz = 3\n", encoding="utf-8")
    expected = {"files": 2, "lines": 3}
    assert json.loads(await registry.execute("count_python", {})) == expected
    print("正常目录通过，2 个文件，3 行")

    with patch.object(lesson13, "count_python", wraps=lesson13.count_python) as counter:
        for args in ({"path": "../"}, {"path": "."}):
            rejected = await registry.execute("count_python", args)
            assert is_tool_error_result(rejected)
        counter.assert_not_called()
    print("额外路径参数均被拒绝，统计函数未执行")

    with exclude_file_paths(root):
        denied = await registry.execute("count_python", {})
        assert is_tool_error_result(denied)
        assert denied.error_code == "workspace_read"
        assert str(root) not in denied
    print("工作区访问受限，返回明确错误且未暴露目录")

    restored = await registry.execute("count_python", {})
    assert json.loads(restored) == expected
    print("限制解除后，统计结果恢复")


def main() -> None:
    with TemporaryDirectory() as directory:
        asyncio.run(exercise(Path(directory)))
