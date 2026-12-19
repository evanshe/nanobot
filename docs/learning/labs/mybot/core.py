"""Shared contracts for a synchronous agent with zero-argument tools."""

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class Call:
    id: str
    name: str
    arguments: dict


@dataclass
class Reply:
    text: str = ""
    calls: list[Call] = field(default_factory=list)


@dataclass
class Result:
    text: str
    reason: str
    messages: list[dict]
    requests: int
    executions: int


class Provider(Protocol):
    def complete(self, messages: list[dict], tools: list[dict]) -> Reply:
        """Return the next model response for this transcript."""
        ...


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    execute: Callable[[], str]


class Registry:
    def __init__(self, tools: list[Tool]):
        self._tools = {tool.name: tool for tool in tools}
        if len(self._tools) != len(tools):
            raise ValueError("工具名称不能重复")

    def schemas(self) -> list[dict]:
        return [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description,
                    "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
                },
            }
            for tool in self._tools.values()
        ]

    def invoke(self, call: Call) -> str:
        if not isinstance(call.name, str) or call.name not in self._tools:
            raise ValueError("未知工具")
        if not isinstance(call.arguments, dict) or call.arguments:
            raise ValueError("工具只接受空参数对象")
        return self._tools[call.name].execute()
