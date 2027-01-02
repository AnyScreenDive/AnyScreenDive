"""DeepSeek pixel-coordinate model profile and shared ModelProfile base."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class ModelProfile:
    """Wire-protocol and image-grounding profile for a VLM backend."""

    name: str = "deepseek"
    dialect: str = "deepseek"
    coord_space: str = "pixel"
    watch_max_edge: int = 1470
    jpeg_quality: int = 65
    fast_max_tokens: int = 320
    fast_temperature: float = 0.0
    reflect_max_tokens: int = 2048
    reflect_temperature: float = 0.0
    image_token_estimate: int = 900
    context_max_tokens: int = 131072
    reserve_output_tokens: int = 4096
    evict_high_ratio: float = 0.90
    wan_prune_threshold: int = 20
    wait_clamp_ms: int | None = None
    id_slot: int | None = None

    def build_fast_extras(self) -> dict[str, Any]:
        return {}

    def build_reflect_extras(self) -> dict[str, Any]:
        return {}


@dataclass(frozen=True)
class DeepSeekProfile(ModelProfile):
    def _chat_extras(self) -> dict[str, Any]:
        # Keep thinking mode aligned across fast and S2 reflect to avoid busting upstream KV prefix shards.
        return {"reasoning_effort": "none", "chat_template_kwargs": {"enable_thinking": False, "thinking_mode": "chat"}}

    build_fast_extras = _chat_extras
    build_reflect_extras = _chat_extras


DEEPSEEK_PROFILE = DeepSeekProfile()
