"""Per-run LLM token usage accumulator for Skydive (S1/S2/Splitter/Auditor)."""

from __future__ import annotations

import contextlib
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

_ROLE_ALIASES = {
    "executor": "executor",
    "fast_action": "executor",
    "reflection": "executor",
    "reflect": "executor",
    "splitter": "splitter",
    "split": "splitter",
    "replan": "replan",
    "auditor": "auditor",
    "audit": "auditor",
}


def _norm_role(role: str | None) -> str:
    clean = str(role or "").strip().lower()
    return _ROLE_ALIASES.get(clean, clean)


def _pos_int(val: Any) -> int:
    return int(val) if isinstance(val, (int, float)) and not isinstance(val, bool) and val > 0 else 0


class TokenUsageAccumulator:
    def __init__(self) -> None:
        self.input_tokens = self.output_tokens = self.cached_tokens = self.calls = 0
        self.by_role: dict[str, dict[str, int]] = {}

    def record(self, usage: Any, *, role: str | None = None) -> None:
        if not isinstance(usage, dict):
            return
        details = usage.get("prompt_tokens_details") or usage.get("input_tokens_details")
        prompt = _pos_int(usage["prompt_tokens"] if usage.get("prompt_tokens") is not None else usage.get("input_tokens"))
        output = _pos_int(usage["completion_tokens"] if usage.get("completion_tokens") is not None else usage.get("output_tokens"))
        if usage.get("cached_tokens") is not None:
            raw_cached = usage["cached_tokens"]
        elif isinstance(details, dict) and details.get("cached_tokens") is not None:
            raw_cached = details.get("cached_tokens")
        else:
            raw_cached = usage.get("prompt_cache_hit_tokens")
        cached = _pos_int(raw_cached)
        if prompt or output or cached:
            delta_in = max(0, prompt - cached) if prompt >= cached else prompt
            self.input_tokens += delta_in
            self.output_tokens += output
            self.cached_tokens += cached
            self.calls += 1
            eff_role = _norm_role(role if role is not None else ACTIVE_TOKEN_ROLE.get())
            if eff_role:
                bucket = self.by_role.setdefault(eff_role, {"input": 0, "output": 0, "cached": 0, "calls": 0})
                bucket["input"] += delta_in
                bucket["output"] += output
                bucket["cached"] += cached
                bucket["calls"] += 1

    @property
    def has_usage(self) -> bool:
        return bool(self.input_tokens or self.output_tokens or self.cached_tokens)

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.cached_tokens + self.output_tokens

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "input": self.input_tokens, "output": self.output_tokens,
            "cached": self.cached_tokens, "calls": self.calls,
        }
        if self.by_role:
            out["by_role"] = {r: dict(v) for r, v in self.by_role.items()}
        return out


ACTIVE_TOKEN_TRACKER: ContextVar[TokenUsageAccumulator | None] = ContextVar("skydive_active_token_tracker", default=None)
ACTIVE_TOKEN_ROLE: ContextVar[str | None] = ContextVar("skydive_active_token_role", default=None)


@contextmanager
def token_role(role: str) -> Iterator[None]:
    tok = ACTIVE_TOKEN_ROLE.set(_norm_role(role))
    try:
        yield
    finally:
        ACTIVE_TOKEN_ROLE.reset(tok)


def record_active_usage(usage: Any, *, role: str | None = None) -> None:
    if (tracker := ACTIVE_TOKEN_TRACKER.get()) is not None:
        tracker.record(usage, role=role)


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
