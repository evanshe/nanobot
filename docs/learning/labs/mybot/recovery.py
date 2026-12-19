"""Commit a completed turn in a single-writer session without replaying tools."""

from .core import Provider, Registry, Result
from .loop import run
from .store import Store


def run_saved(provider: Provider, registry: Registry, store: Store, session: str, prompt: str) -> Result:
    """Retry only an interrupted snapshot write, at most once, within this process."""
    previous = store.load(session)
    result = run(provider, registry, prompt, history=previous)
    if result.reason != "completed":
        return result

    try:
        store.save(session, result.messages)
    except InterruptedError:
        current = store.load(session)
        if current == result.messages:
            return result
        if current != previous:
            raise RuntimeError("会话已变化，停止重试以免覆盖新记录")
        store.save(session, result.messages)
    return result
