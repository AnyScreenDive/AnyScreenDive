"""Minimal Anthropic Messages API wire adapter for `structured_llm` and `ExtDualModeLLM`."""

from __future__ import annotations

import json
import re
from typing import Any

ANTHROPIC_VERSION = "2023-06-01"
_DATA_URL_RE = re.compile(r"^data:([^;,]+);base64,(.+)$", re.DOTALL | re.IGNORECASE)


def resolve_anthropic_messages_endpoint(base_url: str) -> str:
    base = base_url.strip().rstrip("/")
    if base.endswith("/messages"):
        return base
    if base.endswith("/v1"):
        return f"{base}/messages"
    return f"{base}/v1/messages"


def _translate_content_block(block: Any) -> dict[str, Any] | None:
    if not isinstance(block, dict):
        return {"type": "text", "text": str(block)} if block else None
    btype = str(block.get("type") or "").strip().lower()
    if btype == "text":
        return {"type": "text", "text": str(block.get("text") or "")}
    if btype == "image_url":
        raw_url = str((block.get("image_url") or {}).get("url") or "").strip()
        if (m := _DATA_URL_RE.match(raw_url)) is not None:
            return {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": m.group(1).strip().lower() or "image/jpeg",
                    "data": m.group(2).strip(),
                },
            }
        if raw_url.startswith(("http://", "https://")):
            return {"type": "image", "source": {"type": "url", "url": raw_url}}
    if btype == "image" and isinstance(block.get("source"), dict):
        return dict(block)
    return None


def _normalize_blocks(content: Any) -> list[dict[str, Any]]:
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    if isinstance(content, list):
        return [b for raw in content if (b := _translate_content_block(raw)) is not None]
    return [{"type": "text", "text": str(content)}] if content else []


def build_anthropic_messages_payload(
    *,
    model: str,
    messages: list[dict[str, Any]],
    max_tokens: int,
    temperature: float | None = None,
    stream: bool = False,
    thinking_enabled: bool = False,
    thinking_budget_tokens: int = 1024,
) -> dict[str, Any]:
    """Translate OpenAI-style chat messages to Anthropic ``/v1/messages`` JSON payload."""
    system_parts: list[str] = []
    out_messages: list[dict[str, Any]] = []
    for msg in messages:
        role = str(msg.get("role") or "user").strip().lower()
        blocks = _normalize_blocks(msg.get("content"))
        if role == "system":
            text = "\n\n".join(b["text"] for b in blocks if b.get("type") == "text" and b.get("text"))
            if text:
                system_parts.append(text)
            continue
        target_role = "assistant" if role == "assistant" else "user"
        if not blocks:
            continue
        if out_messages and out_messages[-1]["role"] == target_role:
            out_messages[-1]["content"].extend(blocks)
        else:
            out_messages.append({"role": target_role, "content": blocks})
    if not out_messages:
        out_messages.append({"role": "user", "content": [{"type": "text", "text": ""}]})

    eff_max = max(1, int(max_tokens))
    payload: dict[str, Any] = {
        "model": model,
        "messages": out_messages,
        "max_tokens": eff_max,
        "stream": bool(stream),
    }
    if system_parts:
        payload["system"] = "\n\n".join(system_parts)
    if thinking_enabled:
        budget = max(1024, int(thinking_budget_tokens))
        if eff_max <= budget:
            payload["max_tokens"] = budget + 1024
        payload["thinking"] = {"type": "enabled", "budget_tokens": budget}
    elif temperature is not None:
        payload["temperature"] = float(temperature)
    return payload


def normalize_anthropic_usage(raw_usage: Any) -> dict[str, Any]:
    if not isinstance(raw_usage, dict):
        return {}
    prompt = int(raw_usage.get("input_tokens") or 0)
    completion = int(raw_usage.get("output_tokens") or 0)
    cached = int(raw_usage.get("cache_read_input_tokens") or 0)
    out: dict[str, Any] = {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": prompt + completion,
    }
    if cached > 0:
        out["cached_tokens"] = cached
        out["prompt_tokens_details"] = {"cached_tokens": cached}
    return out


def extract_anthropic_reply(data: Any) -> tuple[str, str, dict[str, Any]]:
    if not isinstance(data, dict):
        return "", "", {}
    text_parts: list[str] = []
    thinking_parts: list[str] = []
    for block in data.get("content") or ():
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text" and block.get("text"):
            text_parts.append(str(block["text"]))
        elif btype == "thinking" and block.get("thinking"):
            thinking_parts.append(str(block["thinking"]))
    return "".join(text_parts).strip(), "".join(thinking_parts).strip(), normalize_anthropic_usage(data.get("usage"))


def parse_anthropic_sse_event(data_str: str, usage_state: dict[str, int]) -> str:
    """Parse one Anthropic SSE ``data:`` payload, mutating ``usage_state`` and returning text delta."""
    try:
        ev = json.loads(data_str)
    except json.JSONDecodeError:
        return ""
    if not isinstance(ev, dict):
        return ""
    if ev.get("type") == "error" or ev.get("error") is not None:
        raise RuntimeError(f"Anthropic stream error: {ev.get('error') or ev}")
    etype = str(ev.get("type") or "")
    if etype == "message_start":
        msg = ev.get("message")
        raw_u = msg.get("usage") if isinstance(msg, dict) else None
        if isinstance(raw_u, dict):
            usage_state["input_tokens"] = int(raw_u.get("input_tokens") or usage_state.get("input_tokens", 0))
            if raw_u.get("cache_read_input_tokens") is not None:
                usage_state["cache_read_input_tokens"] = int(raw_u["cache_read_input_tokens"])
    elif etype == "message_delta":
        raw_u = ev.get("usage")
        if isinstance(raw_u, dict) and raw_u.get("output_tokens") is not None:
            usage_state["output_tokens"] = int(raw_u["output_tokens"])
    elif etype == "content_block_delta":
        delta = ev.get("delta")
        if isinstance(delta, dict) and delta.get("type") == "text_delta":
            return str(delta.get("text") or "")
    return ""
