"""Exercise MyBot's contracts without a model or a network connection."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from .mybot.core import Call, Registry, Reply, Tool


def main() -> None:
    with TemporaryDirectory() as folder:
        note = Path(folder) / "status.txt"
        note.write_text("准备就绪", encoding="utf-8")
        reads = 0

        def read_status() -> str:
            nonlocal reads
            reads += 1
            return note.read_text(encoding="utf-8")

        tool = Tool("read_status", "读取本次实验的状态", read_status)
        registry = Registry([tool])
        schema = registry.schemas()
        assert schema[0]["function"]["name"] == "read_status"
        assert schema[0]["function"]["parameters"]["additionalProperties"] is False
        assert folder not in json.dumps(schema) and reads == 0

        proposal = Reply(calls=[Call("status_1", "read_status", {})])
        assert not proposal.text and reads == 0
        output = registry.invoke(proposal.calls[0])
        assert output == "准备就绪" and reads == 1
        print("有效调用返回", output)

        for invalid in (
            Call("status_2", "unknown", {}),
            Call("status_3", "read_status", {"path": "other.txt"}),
        ):
            try:
                registry.invoke(invalid)
            except ValueError as error:
                print("已拒绝", error)
            else:
                raise AssertionError("不应执行无效请求")
        assert reads == 1
        print("合法请求 1 次，拒绝 2 次，实际读取 1 次")
