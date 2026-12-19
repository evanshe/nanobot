"""Deterministic replies for a trusted git_snapshot tool. No network."""

import json

from .core import Call, Reply


class OfflineProvider:
    def complete(self, messages: list[dict], tools: list[dict]) -> Reply:
        if not messages:
            raise ValueError("需要一条用户消息或工具结果")
        last = messages[-1]
        if last["role"] == "tool":
            return Reply(text=self._describe(json.loads(last["content"])))
        if last["role"] != "user":
            raise ValueError("最后一条消息应来自用户或工具")

        if last["content"] == "history":
            prior = [m["content"] for m in messages[:-1] if m["role"] == "user"]
            return Reply(text="\n".join(prior) or "暂无历史消息")

        if not any(tool["function"]["name"] == "git_snapshot" for tool in tools):
            raise ValueError("需要注册 git_snapshot")
        call_id = f"git_{len(messages)}"
        return Reply(calls=[Call(call_id, "git_snapshot", {})])

    @staticmethod
    def _describe(snapshot: dict) -> str:
        branch = snapshot["branch"] or "分离 HEAD"
        head = snapshot["head"]
        revision = head[:8] if head else "暂无提交"
        return (
            f"分支 {branch}，HEAD {revision}。"
            f"已暂存 {len(snapshot['staged'])}，未暂存 {len(snapshot['unstaged'])}，"
            f"未跟踪 {len(snapshot['untracked'])}。"
        )
