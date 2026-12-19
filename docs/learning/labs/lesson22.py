"""Manually replay the two requests that the next lesson automates."""

import json

from .lesson17 import demo_repo, query
from .mybot.core import Provider, Registry
from .mybot.git_tool import git_tool
from .mybot.offline import OfflineProvider


def main() -> None:
    with demo_repo() as root:
        provider: Provider = OfflineProvider()
        registry = Registry([git_tool(root)])
        prompt = "当前分支和提交是什么？"
        messages = [{"role": "user", "content": prompt}]
        first = provider.complete(messages, registry.schemas())
        assert first == provider.complete(messages, registry.schemas())
        call, = first.calls
        assert call.name == "git_snapshot" and call.arguments == {}
        print("模型请求工具", call.name, call.id)

        messages.append({
            "role": "assistant", "content": first.text,
            "tool_calls": [{
                "id": call.id, "type": "function",
                "function": {"name": call.name, "arguments": json.dumps(call.arguments)},
            }],
        })
        output = registry.invoke(call)
        messages.append({"role": "tool", "tool_call_id": call.id, "content": output})

        answer = provider.complete(messages, registry.schemas())
        expected = query(root)
        assert expected["head"] and expected["head"][:8] in answer.text
        assert "main" in answer.text and not answer.calls
        print("快照摘要", answer.text)

        messages.append({"role": "assistant", "content": answer.text})
        messages.append({"role": "user", "content": "history"})
        history = provider.complete(messages, [])
        assert history.text == prompt and not history.calls
        print("此前的用户消息", history.text)
