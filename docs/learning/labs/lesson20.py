"""Run a real nanobot tool loop with an offline, deterministic provider."""

import asyncio
import json
from pathlib import Path

from nanobot.agent.runner import AgentRunner, AgentRunSpec
from nanobot.agent.tools.base import Tool
from nanobot.agent.tools.registry import ToolRegistry
from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
from nanobot.utils.llm_runtime import LLMRuntime

from .lesson17 import demo_repo, query
from .lesson18 import report


class GitSnapshot(Tool):
    name = "git_snapshot"
    description = "读取本次演示仓库的分支、提交和工作区状态"
    parameters = {"type": "object", "properties": {}, "additionalProperties": False}
    read_only = True

    def __init__(self, root: Path):
        self.root = root
        self.calls = 0

    async def execute(self) -> str:
        self.calls += 1
        snapshot = await asyncio.to_thread(query, self.root)
        return json.dumps(snapshot, ensure_ascii=False)


class OfflineReporter(LLMProvider):
    def __init__(self, day: str):
        super().__init__(provider_name="offline")
        self.day = day
        self.requests = 0

    def get_default_model(self) -> str:
        return "local-reporter"

    async def chat(self, messages, tools=None, **kwargs) -> LLMResponse:
        self.requests += 1
        if self.requests == 1:
            assert tools and [t["function"]["name"] for t in tools] == ["git_snapshot"]
            call = ToolCallRequest(id="git_1", name="git_snapshot", arguments={})
            return LLMResponse(content=None, tool_calls=[call], finish_reason="tool_calls")

        results = [m for m in messages if m["role"] == "tool" and m["tool_call_id"] == "git_1"]
        assert len(results) == 1, "预期收到一次 git_1 的执行结果"
        snapshot = json.loads(results[0]["content"])
        return LLMResponse(content=report(snapshot, day=self.day))


async def no_summary(_messages, _previous_summary):
    """This short exercise keeps raw history and generates no summary."""
    return None


async def run_assistant(root: Path, day: str) -> str:
    provider = OfflineReporter(day)
    registry = ToolRegistry()
    tool = GitSnapshot(root)
    registry.register(tool)
    runtime = LLMRuntime.capture(provider, provider.get_default_model(), context_window_tokens=32768)
    spec = AgentRunSpec(
        initial_messages=[{"role": "user", "content": f"生成 {day} 的 Git 日报"}],
        tools=registry,
        runtime=runtime,
        max_iterations=3,
        consolidate_history=no_summary,
        max_tool_result_chars=10000,
    )
    result = await AgentRunner().run(spec)
    assert result.stop_reason == "completed", result.final_content
    assert result.tools_used == ["git_snapshot"]
    assert (provider.requests, tool.calls) == (2, 1)
    assert result.final_content
    print(f"模拟模型请求 {provider.requests} 次，真实工具执行 {tool.calls} 次")
    return result.final_content


def main() -> None:
    with demo_repo() as root:
        before = query(root)
        day = "2026-01-02"
        answer = asyncio.run(run_assistant(root, day))
        assert answer == report(before, day=day).strip()
        assert before == query(root), "演示仓库的 Git 快照发生变化"
        print(answer)
        print("验收通过，运行前后 Git 快照一致。")
