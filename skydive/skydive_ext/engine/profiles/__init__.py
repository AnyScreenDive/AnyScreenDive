"""Model dialect profiles (DeepSeek primary, Qwen4 pluggable)."""

from __future__ import annotations

from .deepseek import DEEPSEEK_PROFILE, ModelProfile
from .qwen4 import QWEN4_PROFILE


def resolve_profile(dialect: str = "deepseek", model: str = "") -> ModelProfile:
    d, m = (dialect or "").strip().lower(), (model or "").strip().lower()
    if d == "qwen4" or "qwen4" in m or ("qwen" in m and d != "deepseek"):
        return QWEN4_PROFILE
    return DEEPSEEK_PROFILE


__all__ = ["DEEPSEEK_PROFILE", "QWEN4_PROFILE", "ModelProfile", "resolve_profile"]
