"""A small, reproducible architecture decision for a read-only local CLI."""

import subprocess
import sys
from pathlib import Path

from .lesson17 import demo_repo
from .lesson26 import Observation, compare


def isolated_check(root: Path) -> None:
    """Exercise the exact same repository without site packages or PYTHONPATH."""
    probe = """
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from labs.lesson26 import baseline, standalone
root = Path(sys.argv[2])
before = baseline(root)
result = standalone(root)
assert result.text == before[0] and baseline(root) == before
assert (result.requests, result.executions) == (2, 1)
assert 'nanobot' not in sys.modules
"""
    directory = Path(__file__).resolve().parents[1]
    subprocess.run([sys.executable, "-I", "-S", "-c", probe, str(directory), str(root)],
                   check=True, timeout=30)


def decide(results: dict[str, Observation], *, isolated: bool, need_gateway: bool) -> str:
    if need_gateway:
        return "重新评估网关部署，先验证鉴权、并发和消息恢复"
    if not isolated:
        return "暂缓交付，先排查隔离环境中的依赖"
    item = results["mybot"]
    if (item.requests, item.executions) != (2, 1):
        return "暂缓交付，检查模型和工具调用记录"
    return "采用 mybot 交付本地只读 Git 查询"


def main() -> None:
    with demo_repo() as root:
        results = compare(root)
        isolated_check(root)
        print("独立验证通过 · 标准库与 Git")
        if "nanobot" not in results:
            print("证据限制 · 未完成两套框架的直接对照")
        local = decide(results, isolated=True, need_gateway=False)
        print("本地方案 ·", local)
        assert local.startswith("采用 mybot")
        gateway = decide(results, isolated=True, need_gateway=True)
        print("需求变更 ·", gateway)
        assert gateway.startswith("重新评估")
        assert decide(results, isolated=False, need_gateway=False).startswith("暂缓")
