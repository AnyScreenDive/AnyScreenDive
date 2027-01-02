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
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, ValidationError

from . import _wall_budget as _wb
from . import anthropic_adapter as _anth
from . import credentials as _cr

DEFAULT_BATCH_MAX_REPAIR_ROUNDS = 5
DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS = 3
BUDGET_EXHAUSTED = _wb.BUDGET_EXHAUSTED
REPAIR_SCHEDULE: tuple[tuple[str, int], ...] = (("low", 8192), ("medium", 10240), ("medium", 12288), ("high", 16384), ("high", 16384))
_EFFORT_RANK = {"": 0, "none": 0, "off": 0, "low": 1, "medium": 2, "high": 3}
_EFFORT_MIN_TOKENS = {"low": 8192, "medium": 10240, "high": 16384}
_JSON_OBJ_RE = re.compile(r"\{.*\}", re.DOTALL)
_TRANSIENT_HTTPX_EXCS = (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout, httpx.WriteTimeout, httpx.RemoteProtocolError)


def is_transient_http_status(code: int) -> bool:
    return code in (429, 502, 503, 504)


def is_transient_httpx_exc(exc: BaseException) -> bool:
    return isinstance(exc, _TRANSIENT_HTTPX_EXCS)


class StructuredLLMError(RuntimeError):
    """Structured error carrying objective failure metadata (code/phase/retryable/attempts/elapsed)."""

    def __init__(
        self, message: str, *, error_code: str = "LLM_REQUEST_FAILED", phase: str = "structured_llm",
        retryable: bool = False, attempts: int = 1, elapsed_ms: float = 0.0, cause: str = "",
        provider: str = "", model: str = "",
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.phase = phase
        self.retryable = bool(retryable)
        self.attempts = int(attempts)
        self.elapsed_ms = round(float(elapsed_ms), 1)
        self.cause = cause
        self.provider = provider
        self.model = model

    def to_meta(self) -> dict[str, Any]:
        return {
            "error_code": self.error_code, "phase": self.phase, "retryable": self.retryable,
            "attempts": self.attempts, "elapsed_ms": self.elapsed_ms,
            "cause": self.cause, **({"provider": self.provider} if self.provider else {}),
            **({"model": self.model} if self.model else {}),
        }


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


def token_limit_key(base_url: str | None) -> str:
    """Match upstream ``UnifiedDualModeLLM._token_limit_key``.

    Only the official ``api.openai.com`` host requires ``max_completion_tokens``;
    OpenAI-compatible proxy endpoints keep ``max_tokens``.
    """
    try:
        if urlparse((base_url or "").strip()).hostname == "api.openai.com":
            return "max_completion_tokens"
    except ValueError:
        pass
    return "max_tokens"


def is_deepseek_model(model: str | None, dialect: str = "", *, provider: str = "", base_url: str = "") -> bool:
    """Return True only when genuinely targeting DeepSeek (never from default ``dialect='deepseek'`` alone)."""
    del dialect
    return (
        _cr.resolve_llm_provider(provider) == "deepseek"
        or "deepseek" in (model or "").strip().lower()
        or "deepseek" in (base_url or "").strip().lower()
    )


def downgrade_payload_reasoning(payload: dict[str, Any]) -> dict[str, Any]:
    """Lower thinking overhead for transient-timeout retries while preserving valid provider fields."""
    out = dict(payload)
    eff = str(out.get("reasoning_effort") or "").strip().lower()
    if eff and eff not in ("none", "off", "minimal", "low"):
        out["reasoning_effort"] = "low"
    thinking = out.get("thinking")
    if isinstance(thinking, dict) and str(thinking.get("type") or "").strip().lower() == "enabled":
        out.pop("thinking", None)
        if "temperature" not in out:
            out["temperature"] = 0.0
    ctk = out.get("chat_template_kwargs")
    if isinstance(ctk, dict) and ctk.get("enable_thinking") is True:
        out["chat_template_kwargs"] = {**ctk, "enable_thinking": False}
    return out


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
    limit_key = token_limit_key(base_url)
    if is_openai_reasoning_model(lower_m):
        return {limit_key: max(max_tokens, 6144), **({"reasoning_effort": effort_norm} if thinking_active else {})}
    if stateful_kv or (dialect or "").strip().lower() == "qwen4":
        fields = {"temperature": 0.0, limit_key: max_tokens, "chat_template_kwargs": {"enable_thinking": attempt > 0 or thinking_active}}
        if slot_id is not None:
            fields["id_slot"] = int(slot_id)
        return fields
    if is_deepseek_model(lower_m, dialect, provider=provider, base_url=base_url):
        fields: dict[str, Any] = {"temperature": 0.0, limit_key: max_tokens}
        if thinking_active:
            fields["reasoning_effort"] = effort_norm
            if enable_thinking_flag:
                fields["thinking"] = {"type": "enabled"}
        return fields
    if lower_m.startswith("gemini"):
        return {"temperature": 0.0, limit_key: max(max_tokens, 8192), **({"reasoning_effort": effort_norm} if thinking_active else {})}
    return {"temperature": 0.0, limit_key: max_tokens}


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
        try:
            raw_content, reasoning_content, usage = await invoke(attempt_msgs, attempt)
        except Exception as exc:
            err_att = exc.attempts if (attempt == 0 and isinstance(exc, StructuredLLMError) and exc.attempts > 0) else (attempt + 1)
            await _emit("failed", err_att, attempt, last_effort, last_max_tokens, str(exc))
            raise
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
    provider: str = "", wall_timeout_s: float | None = None, model: str = "",
    deadline_monotonic: float | None = None, attempt_timeout_s: float | None = None,
    downgrade_on_timeout_retry: bool = True,
    on_transient_retry: Callable[[int, int, float, str], Awaitable[None] | None] | None = None,
) -> tuple[str, str, dict[str, Any], float]:
    is_anth = _cr.resolve_llm_provider(provider) == "anthropic"
    t0, total_attempts, attempt, resp = time.perf_counter(), max(0, max_retries) + 1, 0, None
    now0 = time.monotonic()
    wall_deadline = (now0 + float(wall_timeout_s)) if (wall_timeout_s is not None and float(wall_timeout_s) > 0) else None
    shared_deadline = float(deadline_monotonic) if deadline_monotonic is not None else None
    deadlines = [d for d in (wall_deadline, shared_deadline) if d is not None]
    deadline = min(deadlines) if deadlines else None
    per_attempt = float(attempt_timeout_s) if (attempt_timeout_s is not None and float(attempt_timeout_s) > 0) else None
    min_retry_room = min(1.0, max(0.05, per_attempt * 0.25)) if per_attempt is not None else 0.05
    phase = str(error_prefix or "structured_llm").strip().lower()

    def _remaining() -> float | None:
        return (deadline - time.monotonic()) if deadline is not None else None

    def _shared_exhausted() -> bool:
        return _wb.budget_exhausted(shared_deadline)

    def _stop_retrying() -> bool:
        return _shared_exhausted() or (deadline is not None and (deadline - time.monotonic()) <= min_retry_room)

    def _retry_sleep_s() -> float:
        wait_s = 0.35 * (attempt + 1)
        if per_attempt is not None:
            wait_s = min(wait_s, max(0.02, per_attempt * 0.2))
        if (left := _remaining()) is not None:
            wait_s = min(wait_s, max(0.0, left * 0.25))
        return max(0.0, wait_s)

    def _watchdog_msg() -> str:
        if wall_timeout_s is not None:
            return f"{error_prefix} LLM wall-time watchdog expired after {float(wall_timeout_s):.1f}s"
        return f"{error_prefix} LLM wall-time watchdog expired"

    def _err(message: str, *, code: str, retryable: bool, cause: str = "") -> StructuredLLMError:
        return StructuredLLMError(
            message, error_code=code, phase=phase, retryable=retryable, attempts=attempt + 1,
            elapsed_ms=(time.perf_counter() - t0) * 1000.0, cause=cause, provider=provider, model=model,
        )

    def _timeout_err(message: str, cause: str) -> StructuredLLMError:
        if _shared_exhausted():
            return _err(
                f"{error_prefix} LLM wall budget exhausted (remaining <= {_wb.MIN_START_BUDGET_S:.1f}s)",
                code=_wb.BUDGET_EXHAUSTED, retryable=False, cause="budget_exhausted",
            )
        return _err(message, code="LLM_TIMEOUT", retryable=True, cause=cause)

    async def _notify_transient_retry(reason: str) -> None:
        if on_transient_retry is None:
            return
        with contextlib.suppress(Exception):
            res = on_transient_retry(attempt + 1, total_attempts, (time.perf_counter() - t0) * 1000.0, reason)
            if inspect.isawaitable(res):
                await res

    downgrade_reasoning = False
    while attempt < total_attempts:
        if _shared_exhausted():
            raise _timeout_err(_watchdog_msg(), "wall_timeout")
        rem = _remaining()
        if rem is not None and rem <= 0.0:
            raise _timeout_err(_watchdog_msg(), "wall_timeout")
        call_timeout = (min(per_attempt, rem) if rem is not None else per_attempt) if per_attempt is not None else rem
        try:
            req_payload = payload_fn()
            if downgrade_reasoning and downgrade_on_timeout_retry:
                req_payload = downgrade_payload_reasoning(req_payload)
            post = client.post(endpoint, headers=headers_fn(), json=req_payload)
            resp = await (asyncio.wait_for(post, timeout=call_timeout) if call_timeout is not None else post)
        except (TimeoutError, httpx.TimeoutException) as exc:
            if attempt + 1 < total_attempts and not _stop_retrying():
                downgrade_reasoning = True
                await _notify_transient_retry(type(exc).__name__)
                if (wait_s := _retry_sleep_s()) > 0.0:
                    await asyncio.sleep(wait_s)
                attempt += 1
                continue
            raise _timeout_err(
                f"{error_prefix} LLM request timed out ({type(exc).__name__})", type(exc).__name__,
            ) from exc
        except Exception as exc:
            if is_transient_httpx_exc(exc):
                if attempt + 1 < total_attempts and not _stop_retrying():
                    await _notify_transient_retry(type(exc).__name__)
                    if (wait_s := _retry_sleep_s()) > 0.0:
                        await asyncio.sleep(wait_s)
                    attempt += 1
                    continue
                if isinstance(exc, httpx.TimeoutException):
                    raise _timeout_err(
                        f"{error_prefix} LLM transport error ({type(exc).__name__}: {str(exc)[:160]})",
                        type(exc).__name__,
                    ) from exc
                raise _err(
                    f"{error_prefix} LLM transport error ({type(exc).__name__}: {str(exc)[:160]})",
                    code="LLM_TRANSPORT_ERROR", retryable=True, cause=type(exc).__name__,
                ) from exc
            raise
        if is_transient_http_status(resp.status_code) and attempt + 1 < total_attempts and not _stop_retrying():
            await _notify_transient_retry(f"HTTP {resp.status_code}")
            if (wait_s := _retry_sleep_s()) > 0.0:
                await asyncio.sleep(wait_s)
            attempt += 1
            continue
        if resp.status_code >= 400 and fallback_fn is not None and fallback_fn(resp.status_code, resp.text[:300]):
            if deadline is not None and (_remaining() or 0.0) <= 0.0:
                raise _timeout_err(f"{error_prefix} LLM wall-time watchdog expired during fallback", "wall_timeout")
            continue
        break
    assert resp is not None
    if resp.status_code >= 400:
        body = resp.text[:300]
        raise _err(
            f"{error_prefix} LLM HTTP {resp.status_code}: {body}",
            code=f"LLM_HTTP_{resp.status_code}", retryable=is_transient_http_status(resp.status_code), cause=body[:160],
        )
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
    http_transient_retries: int = 2, wall_timeout_s: float | None = None,
    deadline_monotonic: float | None = None,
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

    call_t0_perf, call_start_mono = time.perf_counter(), time.monotonic()
    retries = max(0, int(http_transient_retries))
    default_wall = max(float(timeout_s), min(90.0, float(timeout_s) * (1.0 + min(retries, 2) * 1.1)))
    eff_wall_timeout = float(wall_timeout_s) if wall_timeout_s is not None else default_wall
    run_deadline = float(deadline_monotonic) if deadline_monotonic is not None else None
    shared_deadline = run_deadline if run_deadline is not None else (call_start_mono + eff_wall_timeout)
    phase = str(error_prefix or "structured_llm").strip().lower()

    async def _invoke(attempt_messages: list[dict[str, Any]], attempt: int) -> tuple[str, str, dict[str, Any]]:
        now = time.monotonic()
        if run_deadline is not None:
            if _wb.resolve_call_timeout(float(timeout_s), run_deadline, now=now) is None:
                raise StructuredLLMError(
                    f"{error_prefix} LLM wall budget exhausted before attempt",
                    error_code=_wb.BUDGET_EXHAUSTED, phase=phase, retryable=False, attempts=attempt + 1,
                    elapsed_ms=(time.perf_counter() - call_t0_perf) * 1000.0,
                    cause="budget_exhausted", provider=eff_provider, model=active_model,
                )
            rem_run = _wb.remaining_wall_s(run_deadline, now=now)
            assert rem_run is not None
            if wall_timeout_s is not None:
                rem_wall = (call_start_mono + float(wall_timeout_s)) - now
                if rem_wall <= 0.0:
                    raise StructuredLLMError(
                        f"{error_prefix} LLM wall-time watchdog expired after {float(wall_timeout_s):.1f}s",
                        error_code="LLM_TIMEOUT", phase=phase, retryable=True, attempts=attempt + 1,
                        elapsed_ms=(time.perf_counter() - call_t0_perf) * 1000.0,
                        cause="wall_timeout", provider=eff_provider, model=active_model,
                    )
                outer_wall_timeout = min(rem_wall, rem_run)
            else:
                outer_wall_timeout = min(eff_wall_timeout, rem_run)
            attempt_timeout = min(float(timeout_s), outer_wall_timeout)
        else:
            rem_shared = shared_deadline - now
            if rem_shared <= 0.0:
                raise StructuredLLMError(
                    f"{error_prefix} LLM wall-time watchdog expired after {eff_wall_timeout:.1f}s",
                    error_code="LLM_TIMEOUT", phase=phase, retryable=True, attempts=attempt + 1,
                    elapsed_ms=(time.perf_counter() - call_t0_perf) * 1000.0,
                    cause="wall_timeout", provider=eff_provider, model=active_model,
                )
            outer_wall_timeout = max(rem_shared, 0.05)
            attempt_timeout = min(float(timeout_s), outer_wall_timeout)
        async def _on_http_retry(failed_att: int, total_http: int, http_elapsed_ms: float, reason: str) -> None:
            if on_attempt is None:
                return
            eff, tok = attempt_reasoning_config(attempt, initial_reasoning=initial_reasoning, initial_max_tokens=initial_max_tokens)
            ev = StructuredAttemptEvent(
                "transient_retry", failed_att, total_http, attempt, max(0, int(max_repair_rounds)), eff, tok, http_elapsed_ms, reason,
            )
            if inspect.isawaitable(res := on_attempt(ev)):
                await res

        try:
            raw_content, reasoning, usage, _ = await post_chat_completion_with_retry(
                http, endpoint, headers_fn=lambda: headers,
                payload_fn=lambda: _build_payload(attempt_messages, attempt),
                max_retries=retries, fallback_fn=_eff_fallback,
                error_prefix=error_prefix, provider=eff_provider,
                attempt_timeout_s=attempt_timeout, wall_timeout_s=outer_wall_timeout,
                deadline_monotonic=run_deadline, model=active_model,
                on_transient_retry=_on_http_retry if on_attempt is not None else None,
            )
        except StructuredLLMError as exc:
            if not exc.phase or exc.phase == "structured_llm":
                exc.phase = phase
            raise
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
    "BUDGET_EXHAUSTED", "DEFAULT_BATCH_MAX_REPAIR_ROUNDS", "DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS", "REPAIR_SCHEDULE",
    "StructuredAttemptEvent", "StructuredLLMError", "StructuredLLMResult",
    "attempt_reasoning_config", "build_reasoning_payload_fields",
    "build_repair_feedback", "call_structured_json_with_repair", "call_structured_model",
    "downgrade_payload_reasoning",
    "extract_chat_completion_reply", "extract_json_object", "format_json_error", "format_pydantic_error",
    "is_deepseek_model", "is_openai_reasoning_model", "token_limit_key",
    "is_transient_http_status", "is_transient_httpx_exc", "normalize_thinking_level",
    "post_chat_completion_with_retry", "recommended_max_tokens", "run_structured_repair_loop", "validate_pydantic_model",
]
