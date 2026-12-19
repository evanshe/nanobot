"""A bounded synchronous conversation with OpenAI-style messages."""

import json
from copy import deepcopy

from .core import Provider, Registry, Result


def run(
    provider: Provider, registry: Registry, prompt: str, history: list[dict] | None = None,
    *, max_requests: int = 4, max_tools: int = 2,
) -> Result:
    if max_requests < 0 or max_tools < 0:
        raise ValueError("调用上限不能为负数")
    messages = deepcopy(history) if history is not None else []
    messages.append({"role": "user", "content": prompt})
    seen: set[str] = set()
    executions = 0

    for requests in range(1, max_requests + 1):
        reply = provider.complete(deepcopy(messages), registry.schemas())
        if not reply.calls:
            if not reply.text.strip():
                raise ValueError("模型返回空答复")
            messages.append({"role": "assistant", "content": reply.text})
            return Result(reply.text, "completed", messages, requests, executions)

        if executions + len(reply.calls) > max_tools:
            return Result("工具预算不足", "max_tools", messages, requests, executions)
        calls = []
        for call in reply.calls:
            if not isinstance(call.id, str) or not call.id.strip() or call.id in seen:
                raise ValueError("工具调用 ID 为空或重复")
            seen.add(call.id)
            calls.append({
                "id": call.id, "type": "function",
                "function": {
                    "name": call.name,
                    "arguments": json.dumps(call.arguments, ensure_ascii=False),
                },
            })

        messages.append({"role": "assistant", "content": reply.text, "tool_calls": calls})
        for call in reply.calls:
            output = registry.invoke(call)
            executions += 1
            messages.append({"role": "tool", "tool_call_id": call.id, "content": output})

    return Result("模型请求次数已达上限", "max_requests", messages, max_requests, executions)
