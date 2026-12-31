"""Shared strict-validation & escalating-thinking self-repair kernel for structured LLM JSON outputs."""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

from . import anthropic_adapter as _anth
from . import credentials as _cr

DEFAULT_BATCH_MAX_REPAIR_ROUNDS = 5
DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS = 3
REPAIR_SCHEDULE: tuple[tuple[str, int], ...] = (("low", 8192), ("medium", 10240), ("medium", 12288), ("high", 16384), ("high", 16384))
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
    return str(msg.get("content") or "").strip(), str(msg.get("reasoning_content") or msg.get("reasoning") or "").strip(), usage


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


def attempt_reasoning_config(attempt: int, *, initial_reasoning: str, initial_max_tokens: int) -> tuple[str, int]:
    norm_initial = normalize_thinking_level(initial_reasoning) or "none"
    if attempt == 0:
        return norm_initial, initial_max_tokens
    sched_effort, sched_tokens = REPAIR_SCHEDULE[min(attempt - 1, len(REPAIR_SCHEDULE) - 1)]
    effort = norm_initial if _EFFORT_RANK.get(norm_initial, 0) >= _EFFORT_RANK.get(sched_effort, 0) else sched_effort
    return effort, max(initial_max_tokens, sched_tokens, recommended_max_tokens(initial_max_tokens, effort))


def build_repair_feedback(attempt: int, max_rounds: int, error: str, *, extra_hint: str = "", english: bool = False) -> str:
    hint = f" {extra_hint.strip()}" if extra_hint and extra_hint.strip() else ""
    if english:
        return (
            f"The previous output failed schema or consistency validation (repair {attempt}/{max_rounds}):\n{error}\n\n"
            f"Fix every issue above and return ONLY a strictly valid complete JSON object (no Markdown code fences or extra prose).{hint}"
        )
    return (
        f"上一次输出未通过格式或自洽性校验（第 {attempt}/{max_rounds} 次修正）：\n{error}\n\n"
        f"请针对上述报错逐项修正，仅输出严格合法的完整 JSON 对象（禁止 Markdown 代码块或多余说明）。{hint}"
    )


def is_openai_reasoning_model(model: str | None) -> bool:
    return (model or "").strip().lower().startswith(("gpt-5", "gpt-6", "o1", "o3", "o4"))


def is_deepseek_model(model: str | None, dialect: str = "", *, provider: str = "", base_url: str = "") -> bool:
    """Return True only when genuinely targeting DeepSeek (never from default ``dialect='deepseek'`` alone)."""
    del dialect
    return (
        _cr.resolve_llm_provider(provider) == "deepseek"
        or "deepseek" in (model or "").strip().lower()
        or "deepseek" in (base_url or "").strip().lower()
    )


def build_reasoning_payload_fields(
    *, base_url: str, model: str, dialect: str, attempt: int, initial_reasoning: str,
    initial_max_tokens: int, enable_thinking_flag: bool = False, stateful_kv: bool = False,
    provider: str = "", slot_id: int | None = None,
) -> dict[str, Any]:
    from skydive_ext.extensions import (
        StructuredLlmFallbackHooks,
        get_active_extension,
        invoke_flexible,
    )

    sfb = get_active_extension().structured_llm_fallback
    if isinstance(sfb, StructuredLlmFallbackHooks) and sfb.build_reasoning_fields is not None:
        custom = invoke_flexible(
            sfb.build_reasoning_fields,
            base_url=base_url,
            model=model,
            dialect=dialect,
            attempt=attempt,
            initial_reasoning=initial_reasoning,
            initial_max_tokens=initial_max_tokens,
            enable_thinking_flag=enable_thinking_flag,
            stateful_kv=stateful_kv,
            provider=provider,
            slot_id=slot_id,
        )
        if isinstance(custom, dict):
            return custom
    effort, max_tokens = attempt_reasoning_config(attempt, initial_reasoning=initial_reasoning, initial_max_tokens=initial_max_tokens)
    effort_norm = (effort or "").strip().lower()
    thinking_active, lower_m = effort_norm not in ("none", "off", ""), (model or "").strip().lower()
    if _cr.resolve_llm_provider(provider) == "anthropic":
        if enable_thinking_flag and thinking_active:
            budget = max(1024, min(4096, max_tokens // 2))
            return {"max_tokens": max(max_tokens, budget + 1024), "thinking": {"type": "enabled", "budget_tokens": budget}}
        return {"temperature": 0.0, "max_tokens": max_tokens}
    if is_openai_reasoning_model(lower_m):
        return {"max_completion_tokens": max(max_tokens, 6144), **({"reasoning_effort": effort_norm} if thinking_active else {})}
    if stateful_kv or (dialect or "").strip().lower() == "qwen4":
        fields = {"temperature": 0.0, "max_tokens": max_tokens, "chat_template_kwargs": {"enable_thinking": attempt > 0 or thinking_active}}
        if slot_id is not None:
            fields["id_slot"] = int(slot_id)
        return fields
    if is_deepseek_model(lower_m, dialect, provider=provider, base_url=base_url):
        fields: dict[str, Any] = {"temperature": 0.0, "max_tokens": max_tokens}
        if thinking_active:
            fields["reasoning_effort"] = effort_norm
            if enable_thinking_flag:
                fields["thinking"] = {"type": "enabled"}
        return fields
    if lower_m.startswith("gemini"):
        return {"temperature": 0.0, "max_tokens": max(max_tokens, 8192), **({"reasoning_effort": effort_norm} if thinking_active else {})}
    return {"temperature": 0.0, "max_tokens": max_tokens}


async def run_structured_repair_loop[T](
    *, base_messages: list[dict[str, Any]],
    invoke: Callable[[list[dict[str, Any]], int], Awaitable[tuple[str, str, dict[str, Any]]]],
    validator: Callable[[dict[str, Any]], T], max_repair_rounds: int, error_prefix: str = "Structured LLM",
    extra_repair_hint: str = "", on_attempt: Callable[[StructuredAttemptEvent], Awaitable[None] | None] | None = None,
    reasoning_for_attempt: Callable[[int], tuple[str, int]] | None = None,
    english_feedback: bool = False,
) -> StructuredLLMResult[T]:
    rounds = max(0, int(max_repair_rounds))
    total_attempts, last_err, last_content, last_effort, last_max_tokens, t0 = 1 + rounds, "", "", "", 0, time.perf_counter()

    async def _emit(stage: str, att: int, rep: int, eff: str, tok: int, err: str = "") -> None:
        if on_attempt is None:
            return
        with contextlib.suppress(Exception):
            ev = StructuredAttemptEvent(stage, att, total_attempts, rep, rounds, eff, tok, (time.perf_counter() - t0) * 1000.0, err)
            if inspect.isawaitable(res := on_attempt(ev)):
                await res

    for attempt in range(total_attempts):
        last_effort, last_max_tokens = reasoning_for_attempt(attempt) if reasoning_for_attempt is not None else ("", 0)
        attempt_msgs = list(base_messages)
        if attempt > 0:
            attempt_msgs.extend([
                {"role": "assistant", "content": last_content[:8000] or "(empty)"},
                {"role": "user", "content": build_repair_feedback(attempt, rounds, last_err, extra_hint=extra_repair_hint, english=english_feedback)},
            ])
        await _emit("attempt_start", attempt + 1, attempt, last_effort, last_max_tokens, last_err if attempt > 0 else "")
        raw_content, reasoning_content, usage = await invoke(attempt_msgs, attempt)
        try:
            val = validator(extract_json_object(raw_content))
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            await _emit("succeeded", attempt + 1, attempt, last_effort, last_max_tokens)
            return StructuredLLMResult(val, raw_content, reasoning_content, usage, attempt + 1, elapsed_ms)
        except ValueError as exc:
            last_err, last_content = str(exc), raw_content
            if attempt + 1 < total_attempts:
                n_eff, n_tok = reasoning_for_attempt(attempt + 1) if reasoning_for_attempt is not None else ("", 0)
                await _emit("repair_retry", attempt + 1, attempt + 1, n_eff, n_tok, last_err)
    await _emit("failed", total_attempts, rounds, last_effort, last_max_tokens, last_err)
    raise ValueError(f"{error_prefix} failed after {rounds} repair rounds: {last_err}")


async def post_chat_completion_with_retry(
    client: httpx.AsyncClient, endpoint: str, *, headers_fn: Callable[[], dict[str, str]],
    payload_fn: Callable[[], dict[str, Any]], max_retries: int = 0,
    fallback_fn: Callable[[int, str], bool] | None = None, error_prefix: str = "LLM",
    provider: str = "",
) -> tuple[str, str, dict[str, Any], float]:
    is_anth = _cr.resolve_llm_provider(provider) == "anthropic"
    t0, total_attempts, attempt, resp = time.perf_counter(), max(0, max_retries) + 1, 0, None
    while attempt < total_attempts:
        try:
            resp = await client.post(endpoint, headers=headers_fn(), json=payload_fn())
        except Exception as exc:
            if is_transient_httpx_exc(exc) and attempt + 1 < total_attempts:
                await asyncio.sleep(0.35 * (attempt + 1))
                attempt += 1
                continue
            raise
        if is_transient_http_status(resp.status_code) and attempt + 1 < total_attempts:
            await asyncio.sleep(0.35 * (attempt + 1))
            attempt += 1
            continue
        if resp.status_code >= 400 and fallback_fn is not None and fallback_fn(resp.status_code, resp.text[:300]):
            continue
        break
    assert resp is not None
    if resp.status_code >= 400:
        raise RuntimeError(f"{error_prefix} LLM HTTP {resp.status_code}: {resp.text[:300]}")
    extractor = _anth.extract_anthropic_reply if is_anth else extract_chat_completion_reply
    return *extractor(resp.json()), (time.perf_counter() - t0) * 1000.0


async def call_structured_json_with_repair[T](
    *, base_messages: list[dict[str, Any]], validator: Callable[[dict[str, Any]], T], base_url: str, api_key: str,
    model: str, dialect: str = "", slot_id: int | None = None, initial_reasoning: str = "none",
    initial_max_tokens: int = 4096, enable_thinking_flag: bool = False, stateful_kv: bool = False,
    max_repair_rounds: int = DEFAULT_BATCH_MAX_REPAIR_ROUNDS, client: httpx.AsyncClient | None = None,
    timeout_s: float = 45.0, error_prefix: str = "Structured LLM", extra_repair_hint: str = "",
    provider: str = "", english_feedback: bool = False,
    fallback_fn: Callable[[int, str], bool] | None = None,
    on_attempt: Callable[[StructuredAttemptEvent], Awaitable[None] | None] | None = None,
) -> StructuredLLMResult[T]:
    eff_provider = _cr.resolve_llm_provider(provider)
    resolved_base = _cr.normalize_llm_base_url(base_url, eff_provider)
    is_anth = eff_provider == "anthropic"
    endpoint = _anth.resolve_anthropic_messages_endpoint(resolved_base) if is_anth else f"{resolved_base}/chat/completions"
    active_model, active_key = model, api_key
    from skydive_ext.extensions import StructuredLlmFallbackHooks, get_active_extension

    ext = get_active_extension()
    sfb = ext.structured_llm_fallback
    ext_err_fn = sfb.on_http_error if isinstance(sfb, StructuredLlmFallbackHooks) else (sfb or ext.llm_http_fallback)
    if (
        isinstance(sfb, StructuredLlmFallbackHooks)
        and sfb.before_call is not None
        and (pre := sfb.before_call(resolved_base, active_model, active_key)) is not None
    ):
        active_model, active_key = pre
    headers = _cr.build_llm_headers(resolved_base, active_key, model=active_model, provider=eff_provider, slot_id=slot_id)
    owns_client = client is None
    http = client or httpx.AsyncClient(
        timeout=httpx.Timeout(timeout_s, connect=10.0),
        trust_env=False,
        proxy=_cr.resolve_http_proxy(resolved_base),
    )

    def _eff_fallback(status_code: int, body: str) -> bool:
        nonlocal active_model, active_key, headers
        if fallback_fn is not None and fallback_fn(status_code, body):
            return True
        if ext_err_fn is None:
            return False
        fb = ext_err_fn(resolved_base, active_model, status_code, body)
        if not (isinstance(fb, tuple) and len(fb) == 2):
            return False
        new_key, new_model = fb
        if new_key:
            active_key = str(new_key)
        if new_model:
            active_model = str(new_model)
        headers = _cr.build_llm_headers(resolved_base, active_key, model=active_model, provider=eff_provider, slot_id=slot_id)
        return True

    def _build_payload(attempt_messages: list[dict[str, Any]], attempt: int) -> dict[str, Any]:
        rf = build_reasoning_payload_fields(
            base_url=resolved_base, model=active_model, dialect=dialect, attempt=attempt,
            initial_reasoning=initial_reasoning, initial_max_tokens=initial_max_tokens,
            enable_thinking_flag=enable_thinking_flag, stateful_kv=stateful_kv, provider=eff_provider,
            slot_id=slot_id,
        )
        if is_anth:
            th = rf.get("thinking")
            return _anth.build_anthropic_messages_payload(
                model=active_model,
                messages=attempt_messages,
                max_tokens=int(rf.get("max_tokens") or initial_max_tokens),
                temperature=rf.get("temperature"),
                stream=False,
                thinking_enabled=isinstance(th, dict) and th.get("type") == "enabled",
                thinking_budget_tokens=int((th or {}).get("budget_tokens") or 1024) if isinstance(th, dict) else 1024,
            )
        return {
            "model": active_model, "messages": attempt_messages, "stream": False,
            "response_format": {"type": "json_object"}, **rf,
        }

    async def _invoke(attempt_messages: list[dict[str, Any]], attempt: int) -> tuple[str, str, dict[str, Any]]:
        raw_content, reasoning, usage, _ = await post_chat_completion_with_retry(
            http, endpoint, headers_fn=lambda: headers,
            payload_fn=lambda: _build_payload(attempt_messages, attempt),
            max_retries=0, fallback_fn=_eff_fallback, error_prefix=error_prefix, provider=eff_provider,
        )
        from .token_tracker import record_active_usage

        record_active_usage(usage)
        return raw_content, reasoning, usage

    try:
        return await run_structured_repair_loop(
            base_messages=base_messages, invoke=_invoke, validator=validator, max_repair_rounds=max_repair_rounds,
            error_prefix=error_prefix, extra_repair_hint=extra_repair_hint, on_attempt=on_attempt,
            english_feedback=english_feedback,
            reasoning_for_attempt=lambda att: attempt_reasoning_config(att, initial_reasoning=initial_reasoning, initial_max_tokens=initial_max_tokens),
        )
    finally:
        if owns_client:
            await http.aclose()


async def call_structured_model[ModelT: BaseModel](model_cls: type[ModelT], **kwargs: Any) -> StructuredLLMResult[ModelT]:
    return await call_structured_json_with_repair(validator=lambda obj: validate_pydantic_model(model_cls, obj), **kwargs)


__all__ = [
    "DEFAULT_BATCH_MAX_REPAIR_ROUNDS", "DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS", "REPAIR_SCHEDULE",
    "StructuredAttemptEvent", "StructuredLLMResult", "attempt_reasoning_config", "build_reasoning_payload_fields",
    "build_repair_feedback", "call_structured_json_with_repair", "call_structured_model",
    "extract_chat_completion_reply", "extract_json_object", "format_json_error", "format_pydantic_error",
    "is_deepseek_model", "is_openai_reasoning_model",
    "is_transient_http_status", "is_transient_httpx_exc", "normalize_thinking_level",
    "post_chat_completion_with_retry", "recommended_max_tokens", "run_structured_repair_loop", "validate_pydantic_model",
]
