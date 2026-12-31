"""Generic context-managed watchdog guard registry for active runs."""

from __future__ import annotations

import contextlib
import threading
from collections.abc import Callable
from types import TracebackType
from typing import Any, Literal

_GUARD_LOCK = threading.Lock()
_ACTIVE_GUARDS: list[RunWatchdogGuard] = []


class RunWatchdogGuard:
    """Context manager that registers, tracks, and cleanly disposes a run's watchdog guard."""

    def __init__(
        self,
        *,
        watchdog: Any | None = None,
        on_eof: Callable[[], None] | None = None,
        on_dispose: Callable[[], None] | None = None,
        auto_start: bool = False,
    ) -> None:
        self.watchdog = watchdog
        self._on_eof = on_eof
        self._on_dispose = on_dispose
        self._auto_start = auto_start
        self._state: Literal["idle", "active", "disposed"] = "idle"
        self._eof_called = False
        self._lock = threading.Lock()

    @property
    def active(self) -> bool:
        return self._state == "active"

    @property
    def disposed(self) -> bool:
        return self._state == "disposed"

    def __enter__(self) -> RunWatchdogGuard:
        with self._lock:
            self._state = "active"
        with _GUARD_LOCK:
            if self not in _ACTIVE_GUARDS:
                _ACTIVE_GUARDS.append(self)
        if self._auto_start and self.watchdog is not None and callable(start := getattr(self.watchdog, "start", None)):
            start()
        return self

    def trigger_eof(self) -> None:
        with self._lock:
            if self._eof_called or self._state == "disposed":
                return
            self._eof_called = True
        if self._on_eof is not None:
            with contextlib.suppress(Exception):
                self._on_eof()

    def dispose(self) -> None:
        with self._lock:
            if self._state == "disposed":
                return
            self._state = "disposed"
        with _GUARD_LOCK:
            if self in _ACTIVE_GUARDS:
                _ACTIVE_GUARDS.remove(self)
        if self.watchdog is not None:
            if callable(mark := getattr(self.watchdog, "mark_flushed", None)):
                with contextlib.suppress(Exception):
                    mark()
            if callable(stop := getattr(self.watchdog, "stop", None)):
                with contextlib.suppress(Exception):
                    stop()
        if self._on_dispose is not None:
            with contextlib.suppress(Exception):
                self._on_dispose()

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        del exc_type, exc_val, exc_tb
        self.dispose()


def active_watchdog_guards() -> tuple[RunWatchdogGuard, ...]:
    """Return a snapshot of currently active ``RunWatchdogGuard`` instances."""
    with _GUARD_LOCK:
        return tuple(_ACTIVE_GUARDS)


def flush_active_watchdog_guards() -> int:
    """Invoke ``trigger_eof()`` on all currently active guards (LIFO order)."""
    with _GUARD_LOCK:
        guards = list(reversed(_ACTIVE_GUARDS))
    for guard in guards:
        guard.trigger_eof()
    return len(guards)


__all__ = [
    "RunWatchdogGuard",
    "active_watchdog_guards",
    "flush_active_watchdog_guards",
]
