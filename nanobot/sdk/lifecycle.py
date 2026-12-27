from __future__ import annotations

import asyncio
from collections.abc import Generator
from contextlib import contextmanager
from threading import RLock
from typing import Any


class SDKLifecycle:
    """Track operations that require the SDK's profile lease."""

    def __init__(self) -> None:
        self._lock = RLock()
        self._closed = False
        self._operations: dict[asyncio.Task[Any], asyncio.Future[None]] = {}

    @contextmanager
    def synchronous_operation(self) -> Generator[None]:
        with self._lock:
            if self._closed:
                raise RuntimeError("Nanobot SDK is closed")
            yield

    @contextmanager
    def operation(self) -> Generator[None]:
        task = asyncio.current_task()
        assert task is not None
        with self.synchronous_operation():
            outer = task in self._operations
            if not outer:
                self._operations[task] = asyncio.get_running_loop().create_future()
        try:
            yield
        finally:
            if not outer:
                self._finish(task)

    def track(self, task: asyncio.Task[Any]) -> None:
        with self.synchronous_operation():
            self._operations[task] = asyncio.get_running_loop().create_future()
            task.add_done_callback(self._finish)

    def _finish(self, task: asyncio.Task[Any]) -> None:
        with self._lock:
            self._operations.pop(task).set_result(None)

    def request_close(self) -> tuple[tuple[asyncio.Task[Any], asyncio.Future[None]], ...]:
        with self._lock:
            if asyncio.current_task() in self._operations:
                raise RuntimeError("Cannot close Nanobot SDK from one of its active operations")
            self._closed = True
            return tuple(self._operations.items())
