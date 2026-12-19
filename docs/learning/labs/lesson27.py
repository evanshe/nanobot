"""Inject failures around a single turn using an offline provider and temporary SQLite."""

from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock

from .mybot.core import Call, Registry, Reply, Tool
from .mybot.recovery import run_saved
from .mybot.store import Store


class InterruptedStore(Store):
    def __init__(self, path: Path, mode: str):
        super().__init__(path)
        self.mode = mode
        self.attempts = 0

    def save(self, session: str, messages: list[dict]) -> None:
        self.attempts += 1
        if self.mode == "persistent" or (self.attempts == 1 and self.mode == "before"):
            raise InterruptedError("提交前中断")
        if self.mode == "conflict":
            super().save(session, [{"role": "assistant", "content": "其他写入"}])
            raise InterruptedError("会话已变化")
        super().save(session, messages)
        if self.attempts == 1 and self.mode == "after":
            raise InterruptedError("提交成功但确认丢失")


def check(path: Path, mode: str) -> None:
    session = "A"
    previous = [{"role": "user", "content": "上一轮"}, {"role": "assistant", "content": "已收到"}]
    Store(path).save(session, previous)
    Store(path).save("B", [{"role": "user", "content": "独立会话"}])
    store = InterruptedStore(path, mode)
    action = Mock(return_value="操作完成")
    if mode == "tool":
        action.side_effect = PermissionError("工具无权限")
    registry = Registry([Tool("record", "模拟一次操作", action)])

    provider = Mock()
    request = Reply(calls=[Call("operation_1", "record", {})])
    answer = Reply(text="收到工具结果")
    if mode == "timeout":
        answer = TimeoutError("工具已执行，第二次模型请求超时")
    if mode == "budget":
        answer = Reply(calls=[Call("operation_2", "record", {}), Call("operation_3", "record", {})])
    provider.complete.side_effect = [request, answer]

    expected_error = {
        "tool": PermissionError, "timeout": TimeoutError,
        "persistent": InterruptedError, "conflict": RuntimeError,
    }.get(mode)
    try:
        result = run_saved(provider, registry, store, session, "记录一次")
    except (PermissionError, TimeoutError, InterruptedError, RuntimeError) as exc:
        assert type(exc) is expected_error, (mode, exc)
        outcome = str(exc)
    else:
        assert expected_error is None
        assert result.reason == ("max_tools" if mode == "budget" else "completed")
        outcome = "工具预算不足" if mode == "budget" else "完成"

    action.assert_called_once_with()
    assert provider.complete.call_count == (1 if mode == "tool" else 2)
    attempts = {"before": 2, "after": 1, "persistent": 2, "conflict": 1}.get(mode, 0)
    assert store.attempts == attempts
    fresh = Store(path)
    assert fresh.load("B") == [{"role": "user", "content": "独立会话"}]
    saved = fresh.load(session)
    if mode in ("before", "after"):
        assert saved == result.messages and saved[:2] == previous
        assert [msg["role"] for msg in saved[2:]] == ["user", "assistant", "tool", "assistant"]
    elif mode == "conflict":
        assert saved == [{"role": "assistant", "content": "其他写入"}]
    else:
        assert saved == previous
    print(f"{mode} · {outcome} · 工具调用 {action.call_count} 次，尝试保存 {store.attempts} 次")


def main() -> None:
    with TemporaryDirectory() as folder:
        for mode in ("timeout", "tool", "budget", "before", "after", "persistent", "conflict"):
            check(Path(folder) / f"{mode}.sqlite", mode)
    print("七种场景通过，未重复调用工具，会话 B 保持原样。")
