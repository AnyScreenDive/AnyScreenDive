"""Single stdin reader-thread parent watchdog and OS interrupt signal plumbing."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import queue
import signal
import sys
import threading
from collections.abc import Callable, Mapping
from typing import Any


class ParentStdinWatchdog:
    """Single dedicated ``stdin`` reader thread handling NDJSON commands and EOF self-termination.

    Activated ONLY when ``ANYSCREENDIVE_PARENT_WATCHDOG=1`` so standalone CLI runs never touch stdin.
    """

    def __init__(
        self,
        *,
        on_eof: Callable[[], None],
        on_command: Callable[[dict[str, Any]], None] | None = None,
        hard_exit_grace_s: float = 4.5,
    ) -> None:
        self._on_eof = on_eof
        self._on_command = on_command
        self._hard_exit_grace_s = max(0.5, min(5.0, float(hard_exit_grace_s)))
        self.commands: queue.Queue[dict[str, Any]] = queue.Queue()
        self.eof_event = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._flushed = threading.Event()

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="skydive-parent-stdin-watchdog", daemon=True)
        self._thread.start()

    def mark_flushed(self) -> None:
        self._flushed.set()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                line = sys.stdin.readline()
            except Exception:
                line = ""
            if line == "":
                self.eof_event.set()

                # Guarantee bounded exit within <= 5s even if an async I/O task is wedged.
                def _force_exit() -> None:
                    if not self._flushed.wait(self._hard_exit_grace_s):
                        os._exit(1)

                threading.Thread(target=_force_exit, name="skydive-watchdog-deadline", daemon=True).start()
                with contextlib.suppress(Exception):
                    self._on_eof()
                return
            raw = line.strip()
            if not raw:
                continue
            with contextlib.suppress(ValueError):
                obj = json.loads(raw)
                if isinstance(obj, dict):
                    self.commands.put(obj)
                    if self._on_command is not None:
                        with contextlib.suppress(Exception):
                            self._on_command(obj)


def should_enable_watchdog() -> bool:
    return os.environ.get("ANYSCREENDIVE_PARENT_WATCHDOG") == "1"


_should_enable_watchdog = should_enable_watchdog


def install_interrupt_signal_handlers(on_signal: Callable[[str], None]) -> dict[int, Any]:
    """Install SIGTERM/SIGINT handlers on the main thread and return prior handlers for restoration."""
    prev_handlers: dict[int, Any] = {}
    if threading.current_thread() is not threading.main_thread():
        return prev_handlers

    def _handler(signum: int, _frame: Any) -> None:
        sig_name = (
            signal.Signals(signum).name.lower()
            if signum in signal.Signals._value2member_map_
            else f"sig{signum}"
        )
        on_signal(sig_name)

    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(ValueError, OSError):
            prev_handlers[sig] = signal.getsignal(sig)
            signal.signal(sig, _handler)
    return prev_handlers


def restore_signal_handlers(prev_handlers: Mapping[int, Any]) -> None:
    """Restore signal handlers returned by ``install_interrupt_signal_handlers``."""
    for sig, prev in prev_handlers.items():
        with contextlib.suppress(ValueError, OSError):
            signal.signal(sig, prev)


class RunInterruptGuard:
    """Coordinate SIGTERM/SIGINT, parent stdin EOF watchdog, and one-shot interrupted flush."""

    def __init__(
        self,
        *,
        loop: asyncio.AbstractEventLoop,
        stop_event: asyncio.Event,
        on_flush: Callable[[str], None],
    ) -> None:
        self._loop = loop
        self._stop_event = stop_event
        self._on_flush = on_flush
        self.interrupted = threading.Event()
        self._flush_done = threading.Event()
        self._prev_handlers: dict[int, Any] = {}
        self._watchdog: ParentStdinWatchdog | None = None

    def start(self) -> None:
        self._prev_handlers = install_interrupt_signal_handlers(self._on_signal)
        if should_enable_watchdog():
            self._watchdog = ParentStdinWatchdog(
                on_eof=lambda: self.flush("parent_stdin_eof"),
                on_command=self._on_command,
            )
            self._watchdog.start()

    def flush(self, reason: str) -> None:
        if self.interrupted.is_set():
            return
        self.interrupted.set()
        try:
            self._on_flush(reason)
        finally:
            self._flush_done.set()
            with contextlib.suppress(RuntimeError):
                self._loop.call_soon_threadsafe(self._stop_event.set)
            if self._watchdog is not None:
                self._watchdog.mark_flushed()

    def _on_command(self, cmd: dict[str, Any]) -> None:
        if str(cmd.get("type") or cmd.get("cmd") or "").lower() in ("stop", "abort", "cancel"):
            with contextlib.suppress(RuntimeError):
                self._loop.call_soon_threadsafe(self._stop_event.set)

    def _on_signal(self, sig_name: str) -> None:
        if not self.interrupted.is_set():
            threading.Thread(
                target=self.flush,
                args=(f"signal_{sig_name}",),
                name=f"skydive-{sig_name}-flush",
                daemon=True,
            ).start()
        with contextlib.suppress(RuntimeError):
            self._loop.call_soon_threadsafe(self._stop_event.set)

    def close(self) -> None:
        restore_signal_handlers(self._prev_handlers)
        if self.interrupted.is_set():
            self._flush_done.wait(timeout=4.0)
        if self._watchdog is not None:
            self._watchdog.mark_flushed()
            self._watchdog.stop()


__all__ = [
    "ParentStdinWatchdog",
    "RunInterruptGuard",
    "_should_enable_watchdog",
    "install_interrupt_signal_handlers",
    "restore_signal_handlers",
    "should_enable_watchdog",
]
