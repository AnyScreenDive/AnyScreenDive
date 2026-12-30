"""Per-run LLM token usage accumulator for Skydive."""

from __future__ import annotations

import contextlib
from contextvars import ContextVar
from typing import Any


def _pos_int(val: Any) -> int:
    return int(val) if isinstance(val, int | float) and not isinstance(val, bool) and val > 0 else 0


class TokenUsageAccumulator:
    def __init__(self) -> None:
        self.input_tokens = 0
        self.output_tokens = 0
        self.cached_tokens = 0
        self.calls = 0

    def record(self, usage: Any) -> None:
        if not isinstance(usage, dict):
            return
        details = usage.get("prompt_tokens_details") or usage.get("input_tokens_details")
        prompt = _pos_int(usage["prompt_tokens"] if usage.get("prompt_tokens") is not None else usage.get("input_tokens"))
        output = _pos_int(usage["completion_tokens"] if usage.get("completion_tokens") is not None else usage.get("output_tokens"))
        cached = _pos_int(
            usage["cached_tokens"]
            if usage.get("cached_tokens") is not None
            else (details.get("cached_tokens") if isinstance(details, dict) else None)
        )
        if prompt or output or cached:
            self.input_tokens += max(0, prompt - cached) if prompt >= cached else prompt
            self.output_tokens += output
            self.cached_tokens += cached
            self.calls += 1

    @property
    def has_usage(self) -> bool:
        return bool(self.input_tokens or self.output_tokens or self.cached_tokens)

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.cached_tokens + self.output_tokens

    def to_dict(self) -> dict[str, int]:
        return {
            "input": self.input_tokens,
            "output": self.output_tokens,
            "cached": self.cached_tokens,
            "calls": self.calls,
        }


ACTIVE_TOKEN_TRACKER: ContextVar[TokenUsageAccumulator | None] = ContextVar("skydive_active_token_tracker", default=None)


def record_active_usage(usage: Any) -> None:
    if (tracker := ACTIVE_TOKEN_TRACKER.get()) is not None:
        tracker.record(usage)


def make_httpx_usage_hook():
    async def _on_response(response: Any) -> None:
        if (tracker := ACTIVE_TOKEN_TRACKER.get()) is None:
            return
        with contextlib.suppress(Exception):
            if getattr(response, "status_code", 0) < 400 and "application/json" in (response.headers.get("content-type") or "").lower():
                await response.aread()
                if isinstance(data := response.json(), dict) and isinstance(data.get("usage"), dict):
                    tracker.record(data["usage"])

    return _on_response
