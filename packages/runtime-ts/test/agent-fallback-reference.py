"""Actual offline Python fallback/retry owner with synthetic physical providers."""
import asyncio
import json
import random
import sys
from types import SimpleNamespace

import nanobot.providers.fallback_provider as fallback_module
from nanobot.events import RetryStatusEvent
from nanobot.providers.base import LLMProvider, LLMResponse
from nanobot.providers.fallback_provider import FallbackProvider

request = json.load(sys.stdin)
random.uniform = lambda _low, high: high
content, thinking, sleeps, states, progress, calls, selected = [], [], [], [], [], [], []
recoveries = 0
clock_ms = 0
fallback_module.time = SimpleNamespace(monotonic=lambda: clock_ms / 1000)


class SyntheticModel(LLMProvider):
    def __init__(self, index):
        super().__init__(None, None, provider_name="openai")
        self.index = index
        self.supports_images = request["candidates"][index].get("supportsImages", True)
        self.attempts = 0

    def get_default_model(self):
        return request["candidates"][self.index]["modelName"]

    async def chat(self, messages, **kwargs):
        return await self.chat_stream(messages, **kwargs)

    async def chat_stream(self, messages, on_content_delta=None, on_thinking_delta=None, **kwargs):
        frames = request["frames"][self.index]
        frame = frames[min(self.attempts, len(frames) - 1)]
        self.attempts += 1
        call = {key: kwargs.get(key) for key in ("model", "max_tokens", "temperature", "reasoning_effort")}
        if request.get("compare_messages"):
            call["messages"] = messages
        calls.append(call)
        for value in frame.get("content", []):
            if on_content_delta:
                await on_content_delta(value)
        for value in frame.get("thinking", []):
            if on_thinking_delta:
                await on_thinking_delta(value)
        response = dict(frame["response"])
        response.pop("tool_calls", None)
        response.pop("usage", None)
        return LLMResponse(**response)


async def main():
    global clock_ms
    models = [SyntheticModel(index) for index in range(len(request["candidates"]))]

    async def collect_content(value):
        content.append(value)

    async def collect_thinking(value):
        thinking.append(value)

    async def collect_status(value):
        states.append({key: getattr(value, key) for key in ("state", "attempt", "max_attempts", "error_kind")})

    async def collect_wait(value):
        progress.append(value)

    async def recover():
        global recoveries
        recoveries += 1

    async def sleep(delay, **kwargs):
        sleeps.append(delay * 1000)
        if kwargs.get("on_retry_wait"):
            kind = "persistent retry" if kwargs["persistent"] else "retry"
            await kwargs["on_retry_wait"](f"Model request failed, {kind} in {max(1, int(round(delay)))}s (attempt {kwargs['attempt']}).")
        if kwargs.get("on_retry_status"):
            await kwargs["on_retry_status"](RetryStatusEvent(state="waiting", attempt=kwargs["attempt"], max_attempts=kwargs["max_attempts"], error_kind=kwargs["error_kind"]))

    async def selection(value):
        selected.append(value.model)

    for model in models:
        model._sleep_with_heartbeat = sleep
    presets = [SimpleNamespace(model=row["modelName"], max_tokens=row["maxTokens"], temperature=row["temperature"], reasoning_effort=row.get("reasoningEffort"), supports_images=row.get("supportsImages", True), context_window_tokens=row["contextWindowTokens"]) for row in request["candidates"][1:]]
    provider = FallbackProvider(models[0], presets, lambda preset: models[next(index for index, row in enumerate(request["candidates"]) if row["modelName"] == preset.model)], fallback_model_observer=selection)
    provider._sleep_with_heartbeat = sleep
    first = request["candidates"][0]
    for clock_ms in request.get("turnClocks", [0]):
        response = await provider.chat_stream_with_retry(messages=request.get("messages", [{"role": "user", "content": "synthetic"}]), model=first["modelName"], max_tokens=first["maxTokens"], temperature=first["temperature"], reasoning_effort=first.get("reasoningEffort"), on_content_delta=collect_content, on_thinking_delta=collect_thinking, on_stream_recover=recover if request.get("recover") else None, on_retry_status=collect_status, on_retry_wait=collect_wait, retry_mode=request.get("mode", "standard"))
    print(json.dumps({"content": content, "thinking": thinking, "sleeps": sleeps, "states": states, "progress": progress, "calls": calls, "selected": selected, "recoveries": recoveries, "response": {key: getattr(response, key) for key in ("content", "finish_reason", "error_kind", "error_should_retry", *(["error_code"] if request.get("compare_messages") else []))}}))


asyncio.run(main())
