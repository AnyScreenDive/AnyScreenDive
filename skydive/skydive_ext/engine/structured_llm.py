"""Shared strict-validation & escalating-thinking self-repair kernel for structured LLM JSON outputs."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

DEFAULT_BATCH_MAX_REPAIR_ROUNDS = 4
DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS = 3
REPAIR_SCHEDULE: tuple[tuple[str, int], ...] = (("low", 8192), ("medium", 10240), ("medium", 12288), ("high", 16384))
_EFFORT_RANK = {"": 0, "none": 0, "off": 0, "low": 1, "medium": 2, "high": 3}
_EFFORT_MIN_TOKENS = {"low": 8192, "medium": 10240, "high": 16384}
_JSON_OBJ_RE = re.compile(r"\{.*\}", re.DOTALL)
_TRANSIENT_HTTPX_EXCS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.WriteTimeout, httpx.RemoteProtocolError)


def is_transient_http_status(code: int) -> bool:
    return code in (429, 502, 503, 504)


def is_transient_httpx_exc(exc: BaseException) -> bool:
    return isinstance(exc, _TRANSIENT_HTTPX_EXCS)


def extract_chat_completion_reply(data: Any) -> tuple[str, str, dict[str, Any]]:
    if not isinstance(data, dict):
        return "", "", {}
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    choices = data.get("choices") or []
    msg = choices[0].get("message") if choices and isinstance(choices[0], dict) else {}
    if not isinstance(msg, dict):
        return "", "", usage
    return (
        str(msg.get("content") or "").strip(),
        str(msg.get("reasoning_content") or msg.get("reasoning") or "").strip(),
        usage,
    )


def normalize_thinking_level(raw: str | None) -> str:
    cleaned = str(raw or "").strip().lower()
    return "none" if cleaned in ("off", "none") else (cleaned if cleaned in ("low", "medium", "high") else "")


def recommended_max_tokens(base_tokens: int, effort: str | None) -> int:
    return max(base_tokens, _EFFORT_MIN_TOKENS.get(normalize_thinking_level(effort), 0))


@dataclass(frozen=True)
class StructuredAttemptEvent:
    stage: str
    attempt: int
    total_attempts: int
    repair_round: int
    max_repair_rounds: int
    reasoning_effort: str = ""
    max_tokens: int = 0
    elapsed_ms: float = 0.0
    error: str = ""


@dataclass
class StructuredLLMResult[T]:
    value: T
    raw_content: str
    reasoning_content: str = ""
    usage: dict[str, Any] = field(default_factory=dict)
    attempts: int = 1
    elapsed_ms: float = 0.0


def format_json_error(src: str, exc: json.JSONDecodeError) -> str:
    snippet = src[max(0, exc.pos - 30) : min(len(src), exc.pos + 30)].replace("\n", "\\n")
    return f"JSON syntax error at line {exc.lineno}, column {exc.colno}: {exc.msg}. Context near error: {snippet!r}"


def extract_json_object(raw: str) -> dict[str, Any]:
    if not (text := (raw or "").strip()):
        raise ValueError("Empty response: expected a JSON object.")
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.IGNORECASE).strip()
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as first_exc:
        if not (m := _JSON_OBJ_RE.search(text)):
            raise ValueError(f"Output did not contain a valid JSON object. {format_json_error(text, first_exc)}") from None
        try:
            obj = json.loads(m.group(0))
        except json.JSONDecodeError as exc:
            raise ValueError(format_json_error(m.group(0), exc)) from None
    if not isinstance(obj, dict):
        raise ValueError(f"Top-level JSON value must be an object (got {type(obj).__name__}).")
    return obj


def format_pydantic_error(exc: ValidationError) -> str:
    def _loc(loc: tuple[Any, ...]) -> str:
        parts: list[str] = []
        for seg in loc:
            if isinstance(seg, int) and parts:
                parts[-1] = f"{parts[-1]}[{seg}]"
            else:
                parts.append(f"[{seg}]" if isinstance(seg, int) else str(seg))
        return ".".join(parts) or "<root>"

    errs = exc.errors()
    lines = [
        f"- {_loc(e.get('loc') or ())}: {e.get('msg') or 'invalid value'}"
        + (f" (got {type(e['input']).__name__}: {e['input']!r})" if e.get("input") is not None else " (got null)")
        for e in errs[:12]
    ]
    if len(errs) > len(lines):
        lines.append(f"- ... and {len(errs) - len(lines)} more validation error(s)")
    return "Schema validation failed:\n" + "\n".join(lines)


def validate_pydantic_model[ModelT: BaseModel](model_cls: type[ModelT], obj: dict[str, Any]) -> ModelT:
    try:
        return model_cls.model_validate(obj)
    except ValidationError as exc:
        raise ValueError(format_pydantic_error(exc)) from None


def build_reasoning_payload_fields(
    *,
    base_url: str,
    model: str,
    dialect: str = "",
    attempt: int = 0,
    initial_reasoning: str = "none",
    initial_max_tokens: int = 4096,
    stateful_kv: bool = False,
) -> dict[str, Any]:
    del base_url, model
    if attempt <= 0:
        effort = normalize_thinking_level(initial_reasoning) or "none"
        max_tok = recommended_max_tokens(initial_max_tokens, effort)
    else:
        idx = min(attempt - 1, len(REPAIR_SCHEDULE) - 1)
        sched_eff, sched_tok = REPAIR_SCHEDULE[idx]
        init_rank = _EFFORT_RANK.get(normalize_thinking_level(initial_reasoning), 0)
        effort = sched_eff if _EFFORT_RANK.get(sched_eff, 0) >= init_rank else normalize_thinking_level(initial_reasoning)
        max_tok = max(initial_max_tokens, sched_tok)
    fields: dict[str, Any] = {"max_tokens": max_tok}
    if stateful_kv or dialect.strip().lower() == "qwen4":
        fields["chat_template_kwargs"] = {"enable_thinking": effort != "none"}
    if effort != "none":
        fields["reasoning_effort"] = effort
    return fields


async def post_chat_completion_with_retry(
    client: httpx.AsyncClient,
    endpoint: str,
    *,
    headers_fn: Callable[[], dict[str, str]],
    payload_fn: Callable[[], dict[str, Any]],
    max_retries: int = 2,
    error_prefix: str = "LLM",
) -> tuple[str, str, dict[str, Any], float]:
    t0 = time.perf_counter()
    total_attempts = max(1, max_retries + 1)
    for attempt in range(total_attempts):
        try:
            resp = await client.post(endpoint, headers=headers_fn(), json=payload_fn())
        except Exception as exc:
            if is_transient_httpx_exc(exc) and attempt + 1 < total_attempts:
                await asyncio.sleep(0.35 * (attempt + 1))
                continue
            raise
        if is_transient_http_status(resp.status_code) and attempt + 1 < total_attempts:
            await asyncio.sleep(0.35 * (attempt + 1))
            continue
        if resp.status_code >= 400:
            body = resp.text[:300]
            raise RuntimeError(f"{error_prefix} HTTP {resp.status_code}: {body}")
        content, reasoning, usage = extract_chat_completion_reply(resp.json())
        from .token_tracker import record_active_usage

        if usage:
            record_active_usage(usage)
        return content, reasoning, usage, (time.perf_counter() - t0) * 1000.0
    raise RuntimeError(f"{error_prefix} request exhausted retries")


async def run_structured_repair_loop[T](
    *,
    base_messages: list[dict[str, Any]],
    invoke: Callable[[list[dict[str, Any]], int], Awaitable[tuple[str, str, dict[str, Any]]]],
    validator: Callable[[dict[str, Any]], T],
    max_repair_rounds: int = DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS,
    error_prefix: str = "StructuredLLM",
    extra_repair_hint: str = "",
    on_attempt: Callable[[StructuredAttemptEvent], Awaitable[None] | None] | None = None,
) -> StructuredLLMResult[T]:
    t0 = time.perf_counter()
    messages = list(base_messages)
    total = max(1, max_repair_rounds + 1)
    last_err = ""
    for attempt in range(total):
        at0 = time.perf_counter()
        raw, reasoning, usage = await invoke(messages, attempt)
        try:
            obj = extract_json_object(raw)
            value = validator(obj)
            if on_attempt is not None:
                res = on_attempt(StructuredAttemptEvent(error_prefix, attempt + 1, total, attempt, max_repair_rounds, elapsed_ms=(time.perf_counter() - at0) * 1000.0))
                if inspect.isawaitable(res):
                    await res
            return StructuredLLMResult(value=value, raw_content=raw, reasoning_content=reasoning, usage=usage, attempts=attempt + 1, elapsed_ms=(time.perf_counter() - t0) * 1000.0)
        except ValueError as exc:
            last_err = str(exc)
            if on_attempt is not None:
                res = on_attempt(StructuredAttemptEvent(error_prefix, attempt + 1, total, attempt, max_repair_rounds, elapsed_ms=(time.perf_counter() - at0) * 1000.0, error=last_err))
                if inspect.isawaitable(res):
                    await res
            if attempt + 1 >= total:
                break
            hint = f"\n{extra_repair_hint}" if extra_repair_hint else ""
            messages = [
                *messages,
                {"role": "assistant", "content": raw or "(empty)"},
                {"role": "user", "content": f"Your previous JSON output was invalid:\n{last_err}{hint}\nReturn ONLY a corrected JSON object."},
            ]
    raise ValueError(f"{error_prefix} validation failed after {max_repair_rounds} repair rounds: {last_err}")
