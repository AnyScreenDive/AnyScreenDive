"""Shared monotonic wall-budget helpers for Skydive LLM, splitter, replan, and audit calls."""

from __future__ import annotations

import time

BUDGET_EXHAUSTED = "BUDGET_EXHAUSTED"
MIN_ATTEMPT_TIMEOUT_S = 1.0
MIN_START_BUDGET_S = 0.5


def remaining_wall_s(deadline_monotonic: float | None, *, now: float | None = None) -> float | None:
    """Return remaining seconds before an absolute monotonic deadline (``None`` when unbounded)."""
    if deadline_monotonic is None:
        return None
    return max(0.0, float(deadline_monotonic) - (time.monotonic() if now is None else float(now)))


def budget_exhausted(
    deadline_monotonic: float | None, *, min_start_s: float = MIN_START_BUDGET_S, now: float | None = None
) -> bool:
    """True when the shared deadline cannot start a useful call (remaining <= ``min_start_s``)."""
    rem = remaining_wall_s(deadline_monotonic, now=now)
    return rem is not None and rem <= float(min_start_s)


def resolve_call_timeout(
    configured_timeout_s: float,
    deadline_monotonic: float | None,
    *,
    floor_s: float = MIN_ATTEMPT_TIMEOUT_S,
    min_start_s: float = MIN_START_BUDGET_S,
    now: float | None = None,
) -> float | None:
    """Clamp one call timeout to ``min(configured, remaining)``; ``None`` means budget cannot start a call."""
    del floor_s
    rem = remaining_wall_s(deadline_monotonic, now=now)
    configured = max(0.05, float(configured_timeout_s))
    if rem is None:
        return configured
    if rem <= float(min_start_s):
        return None
    return max(0.1, min(configured, rem))


__all__ = [
    "BUDGET_EXHAUSTED",
    "MIN_ATTEMPT_TIMEOUT_S",
    "MIN_START_BUDGET_S",
    "budget_exhausted",
    "remaining_wall_s",
    "resolve_call_timeout",
]
