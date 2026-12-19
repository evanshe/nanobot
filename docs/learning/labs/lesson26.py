"""Compare two runners using one offline model, one task and a separate Git check."""

import asyncio
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from .lesson17 import _git, demo_repo
from .mybot.core import Registry
from .mybot.git_tool import git_tool
from .mybot.loop import run
from .mybot.offline import OfflineProvider

PROMPT = "报告当前分支、HEAD 和三类文件改动的数量。"


@dataclass(frozen=True)
class Observation:
    text: str
    requests: int
    executions: int
    elapsed_ms: float


def baseline(root: Path) -> tuple[str, str]:
    """Independent Git commands for the demo fixture (ordinary files, no renames)."""
    branch = _git(root, "branch", "--show-current").strip()
    head = _git(root, "rev-parse", "HEAD").strip()
    status = _git(root, "status", "--porcelain=v1", "--no-renames", "-z")
    flags = [row[:2] for row in status.split("\0") if row]
    staged = sum(x not in " ?" for x, y in flags)
    unstaged = sum(y not in " ?" for x, y in flags)
    expected = (f"分支 {branch}，HEAD {head[:8]}。已暂存 {staged}，"
                f"未暂存 {unstaged}，未跟踪 {flags.count('??')}。")
    return expected, status


def standalone(root: Path) -> Observation:
    tools = Registry([git_tool(root)])
    start = perf_counter()
    result = run(OfflineProvider(), tools, PROMPT)
    elapsed = (perf_counter() - start) * 1000
    assert result.reason == "completed"
    return Observation(result.text, result.requests, result.executions, elapsed)


async def native(root: Path) -> Observation | None:
    try:
        from nanobot.agent.runner import AgentRunner, AgentRunSpec
        from nanobot.agent.tools.registry import ToolRegistry
        from nanobot.providers.base import LLMProvider, LLMResponse, ToolCallRequest
        from nanobot.utils.llm_runtime import LLMRuntime

        from .lesson20 import GitSnapshot, no_summary
    except ModuleNotFoundError as error:
        print(f"原框架跳过，当前环境缺少 {error.name}，只验证自研版与 Git 基准。")
        return None

    class Adapter(LLMProvider):
        requests = 0

        def get_default_model(self):
            return "offline-comparison"

        async def chat(self, messages, tools=None, **kwargs):
            self.requests += 1
            reply = OfflineProvider().complete(messages, tools or [])
            calls = [ToolCallRequest(id=c.id, name=c.name, arguments=c.arguments) for c in reply.calls]
            return LLMResponse(content=reply.text, tool_calls=calls, finish_reason="tool_calls" if calls else "stop")

    provider = Adapter(provider_name="offline")
    tool = GitSnapshot(root)
    tools = ToolRegistry()
    tools.register(tool)
    spec = AgentRunSpec(
        initial_messages=[{"role": "user", "content": PROMPT}], tools=tools,
        runtime=LLMRuntime.capture(provider, provider.get_default_model(), context_window_tokens=32768),
        max_iterations=4, max_tool_result_chars=10000, consolidate_history=no_summary,
    )
    runner = AgentRunner()
    # Leave the tokenizer on its byte estimator. A cold cache otherwise fetches a vocabulary.
    with patch("nanobot.utils.token_encoding.warmup_token_encoding"):
        start = perf_counter()
        result = await runner.run(spec)
        elapsed = (perf_counter() - start) * 1000
    assert result.stop_reason == "completed" and result.final_content
    return Observation(result.final_content, provider.requests, tool.calls, elapsed)


def compare(root: Path) -> dict[str, Observation]:
    expected, status = baseline(root)
    print("Git 基准", expected)
    observations = {"mybot": standalone(root)}
    assert baseline(root) == (expected, status)
    original = asyncio.run(native(root))
    if original is not None:
        observations["nanobot"] = original

    for name, item in observations.items():
        assert item.text == expected, (name, item.text, expected)
        assert (item.requests, item.executions) == (2, 1)
        print(f"{name} · 回答一致，模型请求 {item.requests} 次，工具执行 {item.executions} 次，"
              f"本次循环 {item.elapsed_ms:.2f} ms")
    assert baseline(root) == (expected, status)
    return observations


def main() -> None:
    with demo_repo() as root:
        compare(root)
