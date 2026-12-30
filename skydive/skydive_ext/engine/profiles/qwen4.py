"""Local Qwen4 normalized-coordinate model profile."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .deepseek import ModelProfile


@dataclass(frozen=True)
class Qwen4Profile(ModelProfile):
    name: str = "qwen4"
    dialect: str = "qwen4"
    coord_space: str = "normalized"
    jpeg_quality: int = 75
    fast_max_tokens: int = 96
    reflect_max_tokens: int = 384
    reflect_temperature: float = 0.2
    image_token_estimate: int = 232
    context_max_tokens: int = 16384
    reserve_output_tokens: int = 280
    evict_high_ratio: float = 0.955
    wan_prune_threshold: int = 999999
    wait_clamp_ms: int | None = 800
    id_slot: int | None = 0

    def _qwen_extras(self) -> dict[str, Any]:
        # Keep enable_thinking=False uniformly to protect llama.cpp Qwen4 Jinja KV prefix cache.
        extras: dict[str, Any] = {"cache_prompt": True, "chat_template_kwargs": {"enable_thinking": False}}
        if self.id_slot is not None:
            extras["id_slot"] = self.id_slot
        return extras

    build_fast_extras = _qwen_extras
    build_reflect_extras = _qwen_extras


QWEN4_PROFILE = Qwen4Profile()
