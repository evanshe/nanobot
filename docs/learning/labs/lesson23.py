"""Exercise a successful loop, two independent limits and malformed calls."""

from .lesson17 import demo_repo
from .mybot.core import Call, Registry, Reply, Tool
from .mybot.git_tool import git_tool
from .mybot.loop import run
from .mybot.offline import OfflineProvider


class BatchProvider:
    def __init__(self, ids: list[str]) -> None:
        self.ids = ids

    def complete(self, messages: list[dict], tools: list[dict]) -> Reply:
        return Reply(calls=[Call(key, "probe", {}) for key in self.ids])


def main() -> None:
    with demo_repo() as root:
        registry = Registry([git_tool(root)])
        provider = OfflineProvider()
        result = run(provider, registry, "查看工作树")
        assert (result.reason, result.requests, result.executions) == ("completed", 2, 1)
        assert "main" in result.text
        assert [m["role"] for m in result.messages] == ["user", "assistant", "tool", "assistant"]
        assert result.messages[1]["tool_calls"][0]["id"] == result.messages[2]["tool_call_id"]
        print("正常完成，模型请求 2 次，工具执行 1 次")

        limited = run(provider, registry, "查看工作树", max_requests=1)
        assert (limited.reason, limited.requests, limited.executions) == ("max_requests", 1, 1)
        assert limited.messages[-1]["role"] == "tool"
        print("请求已用完，最后一条消息来自工具")

    events = []
    probe = Registry([Tool("probe", "记录执行次数", lambda: events.append(1) or "ok")])
    batch = run(BatchProvider(["a", "b"]), probe, "检查两次", max_tools=1)
    assert (batch.reason, batch.requests, batch.executions) == ("max_tools", 1, 0)
    assert events == []
    print("工具额度只够一次，整批未执行")

    for ids in (["x", "x"], [" "]):
        try:
            run(BatchProvider(ids), probe, "检查调用编号")
        except ValueError as exc:
            assert "ID" in str(exc)
        else:
            raise AssertionError("非法调用编号应被拒绝")
    assert events == []
    print("重复或空白编号均被拒绝，工具执行 0 次")
