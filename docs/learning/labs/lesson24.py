"""Interleave two sessions and verify durable, isolated transcripts."""

from pathlib import Path
from tempfile import TemporaryDirectory

from .lesson17 import demo_repo
from .mybot.core import Registry
from .mybot.git_tool import git_tool
from .mybot.loop import run
from .mybot.offline import OfflineProvider
from .mybot.store import Store


def main() -> None:
    with TemporaryDirectory() as folder, demo_repo() as root:
        path = Path(folder) / "state" / "chats.db"
        store = Store(path)
        provider = OfflineProvider()
        registry = Registry([git_tool(root)])
        assert store.load("A") == store.load("B") == []

        for key, prompt in [("A", "查分支"), ("B", "查工作树"), ("A", "查提交")]:
            history = store.load(key)
            result = run(provider, registry, prompt, history)
            assert result.reason == "completed"
            assert history == store.load(key)
            store.save(key, result.messages)
        print("已按 A、B、A 顺序保存三轮对话")

        reopened = Store(path)
        for key, expected in [("A", "查分支\n查提交"), ("B", "查工作树")]:
            history = reopened.load(key)
            assert len(history) == (8 if key == "A" else 4)
            assert history[1]["tool_calls"][0]["id"] == history[2]["tool_call_id"]
            recall = run(provider, registry, "history", history)
            assert recall.text == expected and recall.executions == 0
            print(f"会话 {key} 的历史请求", recall.text.splitlines())

        draft = reopened.load("A")
        draft[0]["content"] = "未保存"
        assert reopened.load("A")[0]["content"] == "查分支"
        print("修改读取副本不会改写数据库")
