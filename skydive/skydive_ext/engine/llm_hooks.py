"""LLM, reflector, frame, history, and cycle-detection hooks over upstream skydive_agent."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import inspect
import json
import logging
import time
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

import httpx
import pydantic as _pyd
from skydive_agent.actions import parser as _upstream_parser
from skydive_agent.agent.reflector import PostActionReflector, ReflectionReport
from skydive_agent.config import LLMConfig, sanitize_ascii_field
from skydive_agent.context.history_store import HistoryStore
from skydive_agent.context.memory import SharedKVCacheMemory32K
from skydive_agent.llm import client as _upstream_llm_client
from skydive_agent.llm.client import DualModeLLM, LLMCallResult, UnifiedDualModeLLM
from skydive_agent.types import ActionResult, ReflectionDecision, ScreenFrame, format_ts

from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.devices.protocol import extract_frame_target_meta

from . import _wall_budget as _wb
from . import anthropic_adapter as _anth
from . import credentials as _cr
from . import structured_llm as _sllm
from .credentials import mask_secrets, redact_value
from .parser_ext import parse_mobile_action_line
from .profiles import ModelProfile, resolve_profile

DEFAULT_FAST_ACTION_TIMEOUT_S = 25.0
FAST_ACTION_TIMEOUT_RETRY_MIN_BUDGET_S = 8.0
FAST_ACTION_MAX_TIMEOUT_RETRIES = 1
_log = logging.getLogger(__name__)
_GUARDS_INSTALLED = False
_ORIG_ESTIMATE_IMAGE_TOKENS = ScreenFrame.estimate_image_tokens
_SCROLL_LIKE_VERBS = frozenset({"scroll", "swipe"})
_POINTER_JITTER_VERBS = frozenset({"move", "hover", "click", "tap"})

_REPLAN_REFLECT_GUIDANCE = (
    "Critically verify from the screenshot whether the current stage Goal above is achieved. "
    "Evaluate task_completed strictly for the current stage Goal (do NOT set task_completed=false "
    "to execute future stages listed in [Original User Case] or Remaining planned steps). {tool_instr}"
    "If this step omitted a concrete parameter value (code/password/phone/keyword/amount) that appears "
    "in [Original User Case], extract the exact literal value directly into next_action_plan and "
    "continue (should_continue: true, replan: false). "
    "If execution hit a blocker or went off-track, first check [Execution Progress] (including any "
    "[Recovery History]). Set replan=true ONLY when there is a concrete, immediately actionable UI "
    "recovery path from the current screen that is STRICTLY DISTINCT from any prior failed recovery "
    "attempt (e.g. use an alternate entry or control, undo/clear a conflicting state, or "
    "fix a missed prerequisite). NEVER set replan=true to passively wait or repeatedly "
    "pull-to-refresh/poll for multi-minute external or backend async settlement (e.g. 'try again in "
    "2-5 minutes'), and NEVER repeat a strategy that already failed; when no distinct immediately "
    'actionable UI recovery exists, return {{"task_completed": false, "should_continue": false, '
    '"next_action_plan": "<concise blocker reason>", "replan": false}}. When a distinct actionable '
    'UI recovery DOES exist, return {{"task_completed": false, "should_continue": false, '
    '"next_action_plan": "<reason>", "replan": true, '
    '"replan_reason": "<concise root cause + distinct immediate UI recovery plan>"}}. '
    "Otherwise write a clear next action in next_action_plan ({plan_hint}). {schema_line}"
)


class _ReflectionPayloadModel(_pyd.BaseModel):
    model_config = _pyd.ConfigDict(extra="ignore")
    task_completed: _pyd.StrictBool
    should_continue: _pyd.StrictBool
    next_action_plan: _pyd.StrictStr
    replan: _pyd.StrictBool | None = None
    replan_reason: _pyd.StrictStr | None = None


def validate_reflection_payload(obj: dict[str, Any]) -> tuple[ReflectionDecision, bool, str]:
    if not isinstance(obj, dict):
        raise ValueError(f"Top-level JSON must be an object (got {type(obj).__name__}).")
    try:
        m = _ReflectionPayloadModel.model_validate(obj)
    except _pyd.ValidationError as exc:
        raise ValueError(_sllm.format_pydantic_error(exc)) from None
    plan, replan_flag, replan_reason = m.next_action_plan.strip(), bool(m.replan), (m.replan_reason or "").strip()
    if m.task_completed and m.should_continue:
        raise ValueError("Self-consistency error: task_completed=true cannot have should_continue=true.")
    if replan_flag and m.task_completed:
        raise ValueError("Self-consistency error: replan=true cannot have task_completed=true.")
    if replan_flag and not replan_reason:
        raise ValueError("replan=true requires a non-empty `replan_reason` string explaining root cause and recovery plan.")
    if not m.task_completed and not replan_flag and not plan:
        raise ValueError("Field `next_action_plan` must be a non-empty string when task_completed=false.")
    dec = ReflectionDecision(
        task_completed=False if replan_flag else m.task_completed,
        should_continue=False if replan_flag else m.should_continue,
        next_action_plan=replan_reason if replan_flag else plan,
    )
    return dec, replan_flag, replan_reason


@lru_cache(maxsize=64)
def _encode_data_url(jpeg_bytes: bytes, mime_type: str) -> str:
    return f"data:{mime_type};base64,{base64.b64encode(jpeg_bytes).decode('ascii')}"


class RedactedHistoryStore(HistoryStore):
    """HistoryStore subclass redacting infrastructure tokens before disk persistence."""

    def __init__(
        self, runs_dir: str | Path = "runs", session_id: str | None = None, *,
        include_legacy_sessions: bool = False, secrets: Sequence[str] = (),
    ) -> None:
        self._secrets: list[str] = [s for s in secrets if s]
        super().__init__(runs_dir, session_id=session_id, include_legacy_sessions=include_legacy_sessions)

    def add_secrets(self, secrets: Sequence[str]) -> None:
        self._secrets.extend(s for s in secrets if s and s not in self._secrets)

    def _append_line(self, line: str) -> None:
        super()._append_line(mask_secrets(line, tuple(self._secrets)))

    def _append_event(self, kind: str, *, ts: float | None = None, **fields: Any) -> None:
        super()._append_event(kind, ts=ts, **redact_value(fields, tuple(self._secrets)))

    def save_frame(self, frame: ScreenFrame, *, label: str = "frame") -> ScreenFrame:
        saved = super().save_frame(frame, label=label)
        tg, tid = extract_frame_target_meta(frame)
        if tg is not None or tid is not None or isinstance(frame, MobileScreenFrame):
            return MobileScreenFrame(
                jpeg_bytes=saved.jpeg_bytes, width=saved.width, height=saved.height,
                seq=saved.seq, ts=saved.ts, mime_type=saved.mime_type, saved_path=saved.saved_path,
                display_bounds=saved.display_bounds, display_id=saved.display_id,
                target_generation=tg, target_id=tid,
            )
        return saved


@dataclass(frozen=True)
class MobileScreenFrame(ScreenFrame):
    target_generation: int | None = None
    target_id: str | None = None

    def data_url(self) -> str:
        return _encode_data_url(self.jpeg_bytes, self.mime_type)

    def estimate_image_tokens(self, default_tokens: int = 900) -> int:
        if 0 < default_tokens != 900:
            return default_tokens
        if self.width > 0 and self.height > 0:
            return max(512, min(1600, (self.width * self.height) // 600))
        return default_tokens


def _mobile_estimate_image_tokens(self: ScreenFrame, default_tokens: int = 900) -> int:
    return default_tokens if 0 < default_tokens != 900 else _ORIG_ESTIMATE_IMAGE_TOKENS(self, default_tokens)


def install_upstream_guards() -> None:
    global _GUARDS_INSTALLED
    if not hasattr(_upstream_llm_client, "asyncio"):
        _upstream_llm_client.asyncio = asyncio  # type: ignore[attr-defined]
    _cr.sanitize_no_proxy()
    if not _GUARDS_INSTALLED:
        _upstream_parser.parse_action_line = parse_mobile_action_line  # type: ignore[assignment]
        ScreenFrame.estimate_image_tokens = _mobile_estimate_image_tokens  # type: ignore[method-assign]
        _GUARDS_INSTALLED = True


def _wrap_mobile_frame(frame: ScreenFrame) -> MobileScreenFrame:
    """Wrap ``ScreenFrame`` preserving upstream ``f64c032`` ``display_bounds`` and ``display_id``."""
    tg, tid = extract_frame_target_meta(frame)
    d_bounds = getattr(frame, "display_bounds", None)
    d_id = getattr(frame, "display_id", None)
    if isinstance(frame, MobileScreenFrame) and frame.jpeg_bytes:
        if (
            frame.target_generation == tg
            and frame.target_id == tid
            and frame.display_bounds == d_bounds
            and frame.display_id == d_id
        ):
            return frame
        return MobileScreenFrame(
            jpeg_bytes=frame.jpeg_bytes, width=frame.width, height=frame.height,
            seq=frame.seq, ts=frame.ts, mime_type=frame.mime_type, saved_path=frame.saved_path,
            display_bounds=d_bounds, display_id=d_id,
            target_generation=tg, target_id=tid,
        )
    s = ensure_jpeg_frame(frame) if (not frame.jpeg_bytes and getattr(frame, "rgb", None)) else frame
    return MobileScreenFrame(
        jpeg_bytes=s.jpeg_bytes, width=s.width, height=s.height,
        seq=s.seq, ts=s.ts, mime_type=s.mime_type, saved_path=s.saved_path,
        display_bounds=getattr(s, "display_bounds", d_bounds),
        display_id=getattr(s, "display_id", d_id),
        target_generation=tg, target_id=tid,
    )


async def _exec_with_target_gen(executor: Any, cmd: Any, frame: ScreenFrame | None, target_gen: int | None) -> ActionResult:
    fn = executor.execute
    if target_gen is not None:
        with contextlib.suppress(TypeError, ValueError):
            ps = inspect.signature(fn).parameters
            if "expected_target_generation" in ps or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in ps.values()):
                return await fn(cmd, frame, expected_target_generation=target_gen)
    return await fn(cmd, frame)


class ExtDualModeLLM(UnifiedDualModeLLM):
    """Extended DualModeLLM with explicit ``stateful_kv`` gating, profiles, and retry."""

    def __init__(
        self, cfg: LLMConfig, *, profile: ModelProfile | None = None,
        http_client: httpx.AsyncClient | None = None, session_id: str | None = None,
        slot_id: int | None = None, stateful_kv: bool | None = None, max_retries: int = 1,
        provider: str = "", wall_timeout_s: float | None = None, deadline_monotonic: float | None = None,
    ) -> None:
        install_upstream_guards()
        self.profile = profile or resolve_profile(cfg.dialect, cfg.model)
        self.stateful_kv = _cr.resolve_stateful_kv(
            explicit=stateful_kv,
            base_url=cfg.base_url or "",
            model=cfg.model or "",
            dialect=cfg.dialect or "",
        )
        self.provider = _cr.resolve_llm_provider(provider)
        self.slot_id, self._max_retries = slot_id, max(0, max_retries)
        default_wall = float(getattr(cfg, "timeout_s", DEFAULT_FAST_ACTION_TIMEOUT_S) or DEFAULT_FAST_ACTION_TIMEOUT_S)
        self.wall_timeout_s = (
            max(0.05, min(300.0, float(wall_timeout_s)))
            if wall_timeout_s is not None
            else max(5.0, min(DEFAULT_FAST_ACTION_TIMEOUT_S, default_wall))
        )
        self.deadline_monotonic = float(deadline_monotonic) if deadline_monotonic is not None else None
        self.last_error_code = ""
        from .token_tracker import make_httpx_usage_hook

        client = http_client or httpx.AsyncClient(
            timeout=httpx.Timeout(cfg.timeout_s, connect=10.0),
            trust_env=False,
            proxy=_cr.resolve_http_proxy(cfg.base_url or ""),
            event_hooks={"response": [make_httpx_usage_hook()]},
        )
        super().__init__(cfg, http_client=client, session_id=session_id)
        self._owns_client = http_client is None

    def _is_anthropic(self) -> bool:
        return self.provider == "anthropic"

    def _supports_template_kwargs(self) -> bool:
        """Emit ``chat_template_kwargs`` ONLY when ``stateful_kv=True`` or ``dialect == 'qwen4'`` (never Anthropic / OpenAI reasoning)."""
        return (
            not self._is_anthropic()
            and not _sllm.is_openai_reasoning_model(self.cfg.model)
            and bool(self.stateful_kv or (self.cfg.dialect or "").strip().lower() == "qwen4")
        )

    def _is_deepseek_endpoint(self) -> bool:
        return _sllm.is_deepseek_model(
            self.cfg.model, self.cfg.dialect or "", provider=self.provider, base_url=self.cfg.base_url or ""
        )

    def _profile_extras(self, kind: str) -> dict[str, Any]:
        """Resolve profile extras without silently dropping declared fast-tick thinking-disable params."""
        extras = dict(self.profile.build_fast_extras() if kind == "fast" else self.profile.build_reflect_extras())
        if not extras or self._is_anthropic() or _sllm.is_openai_reasoning_model(self.cfg.model):
            return {}
        allow_tpl = self._supports_template_kwargs() or self._is_deepseek_endpoint()
        if not allow_tpl:
            extras.pop("chat_template_kwargs", None)
        if not (self._supports_template_kwargs() or self._is_deepseek_endpoint()):
            extras = {k: v for k, v in extras.items() if k == "reasoning_effort" and isinstance(v, str)}
        return extras

    def _headers(self) -> dict[str, str]:
        base_hdrs = {k: v for k, v in super()._headers().items() if not (self._is_anthropic() and k.lower() == "authorization")}
        return _cr.build_llm_headers(
            self.cfg.base_url, self.cfg.api_key() or "", extra=base_hdrs,
            model=self.cfg.model, provider=self.provider, slot_id=self.slot_id,
        )

    def _try_http_fallback(self, status_code: int, body: str) -> bool:
        from skydive_ext.extensions import StructuredLlmFallbackHooks, get_active_extension

        ext = get_active_extension()
        fn = ext.llm_http_fallback
        if fn is None:
            sfb = ext.structured_llm_fallback
            fn = sfb.on_http_error if isinstance(sfb, StructuredLlmFallbackHooks) else sfb
        if fn is None:
            return False
        fb = fn(self.cfg.base_url or "", self.cfg.model or "", status_code, body)
        if not (isinstance(fb, tuple) and len(fb) == 2):
            return False
        new_key, new_model = fb
        if new_key:
            self.cfg.api_key_value = str(new_key)
        if new_model:
            self.cfg.model = str(new_model)
        return True

    def _completions_endpoint(self) -> str:
        base = _cr.normalize_llm_base_url(sanitize_ascii_field(self.cfg.base_url), self.provider)
        return _anth.resolve_anthropic_messages_endpoint(base) if self._is_anthropic() else f"{base}/chat/completions"

    def _endpoint(self) -> str:
        return self._completions_endpoint()

    async def verify_reflection(self, messages: list[dict[str, Any]]) -> LLMCallResult:
        """One read-only verification compatible with upstream PostActionReflector recovery."""
        return await self.reflect_low_thinking(messages, repair_attempt=0)

    async def detect_max_model_len(self) -> int | None:
        if isinstance(detected := await super().detect_max_model_len(), int) and detected > 0:
            return detected
        if not self.stateful_kv:
            return None
        with contextlib.suppress(Exception):
            resp = await self._client.get(f"{self._base_root()}/props", headers=self._headers(), timeout=2.0)
            if resp.status_code < 400 and isinstance(props := resp.json(), dict):
                n_ctx = props.get("n_ctx")
                if not isinstance(n_ctx, int) or n_ctx <= 0:
                    dgs = props.get("default_generation_settings")
                    n_ctx = dgs.get("n_ctx") if isinstance(dgs, dict) else None
                if isinstance(n_ctx, int) and n_ctx > 0:
                    return n_ctx
        return None

    def build_fast_action_payload(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        if self._is_anthropic():
            return _anth.build_anthropic_messages_payload(
                model=self.cfg.model,
                messages=messages,
                max_tokens=max(256, int(self.profile.fast_max_tokens)),
                temperature=self.profile.fast_temperature,
                stream=True,
            )
        if _sllm.is_openai_reasoning_model(self.cfg.model):
            return {
                "model": self.cfg.model, "messages": messages, "stream": True,
                "stream_options": {"include_usage": True},
                self._token_limit_key(): max(int(self.profile.fast_max_tokens), 1024),
            }
        extras = self._profile_extras("fast")
        return {
            "model": self.cfg.model, "messages": messages, "stream": True,
            "stream_options": {"include_usage": True}, self._token_limit_key(): self.profile.fast_max_tokens,
            "temperature": self.profile.fast_temperature, **extras,
        }

    def build_low_reflect_payload(self, messages: list[dict[str, Any]], *, repair_attempt: int = 0) -> dict[str, Any]:
        if self._is_anthropic():
            rf = _sllm.build_reasoning_payload_fields(
                base_url=self.cfg.base_url or "", model=self.cfg.model or "",
                dialect=self.cfg.dialect or "", attempt=repair_attempt,
                initial_reasoning="low", initial_max_tokens=self.profile.reflect_max_tokens,
                enable_thinking_flag=repair_attempt > 0, stateful_kv=False, provider=self.provider,
            )
            th = rf.get("thinking")
            return _anth.build_anthropic_messages_payload(
                model=self.cfg.model,
                messages=messages,
                max_tokens=int(rf.get("max_tokens") or self.profile.reflect_max_tokens),
                temperature=rf.get("temperature"),
                stream=False,
                thinking_enabled=isinstance(th, dict) and th.get("type") == "enabled",
                thinking_budget_tokens=int((th or {}).get("budget_tokens") or 1024) if isinstance(th, dict) else 1024,
            )
        payload: dict[str, Any] = {
            "model": self.cfg.model, "messages": messages, "stream": False,
            "response_format": {"type": "json_object"},
        }
        if repair_attempt > 0:
            payload.update(
                _sllm.build_reasoning_payload_fields(
                    base_url=self.cfg.base_url or "", model=self.cfg.model or "",
                    dialect=self.cfg.dialect or "", attempt=repair_attempt,
                    initial_reasoning="low", initial_max_tokens=self.profile.reflect_max_tokens,
                    stateful_kv=self.stateful_kv, provider=self.provider,
                )
            )
            if not (self._supports_template_kwargs() or self._is_deepseek_endpoint()):
                payload.pop("chat_template_kwargs", None)
        elif _sllm.is_openai_reasoning_model(self.cfg.model):
            payload[self._token_limit_key()] = max(int(self.profile.reflect_max_tokens), 2048)
        else:
            payload["temperature"] = self.profile.reflect_temperature
            payload[self._token_limit_key()] = self.profile.reflect_max_tokens
            if extras := self._profile_extras("reflect"):
                payload.update(extras)
        return payload

    async def stream_fast_action(self, messages: list[dict[str, Any]]) -> AsyncIterator[str]:
        self.last_usage, self.last_ttft_ms, self.last_error_code = {}, None, ""
        t0, endpoint = time.perf_counter(), self._completions_endpoint()
        http_retries_used = timeout_retries_used = attempts_made = 0
        is_anth, fallback_used = self._is_anthropic(), False
        while True:
            eff_timeout = _wb.resolve_call_timeout(float(self.wall_timeout_s), self.deadline_monotonic)
            if eff_timeout is None:
                self.last_error_code = _wb.BUDGET_EXHAUSTED
                raise _sllm.StructuredLLMError(
                    "Fast action LLM wall budget exhausted", error_code=_wb.BUDGET_EXHAUSTED,
                    phase="fast_action", retryable=False, attempts=attempts_made,
                    elapsed_ms=(time.perf_counter() - t0) * 1000.0, cause="budget_exhausted",
                    provider=self.provider, model=self.cfg.model,
                )
            attempts_made += 1
            attempt_deadline = time.monotonic() + eff_timeout
            yielded_any = False
            anth_usage: dict[str, int] = {}
            try:
                async with asyncio.timeout(max(0.1, eff_timeout)):
                    async with self._client.stream(
                        "POST", endpoint, headers=self._headers(), json=self.build_fast_action_payload(messages)
                    ) as resp:
                        if (
                            _sllm.is_transient_http_status(resp.status_code)
                            and http_retries_used < self._max_retries
                            and (attempt_deadline - time.monotonic()) > 0.05
                            and not _wb.budget_exhausted(self.deadline_monotonic)
                        ):
                            await resp.aread()
                            http_retries_used += 1
                            await asyncio.sleep(min(0.35 * http_retries_used, max(0.0, attempt_deadline - time.monotonic())))
                            continue
                        if resp.status_code >= 400:
                            body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                            if not yielded_any and not fallback_used and self._try_http_fallback(resp.status_code, body):
                                fallback_used = True
                                endpoint = self._completions_endpoint()
                                attempts_made -= 1
                                continue
                            self.last_error_code = f"LLM_HTTP_{resp.status_code}"
                            raise _sllm.StructuredLLMError(
                                f"Fast action LLM HTTP {resp.status_code}: {body}",
                                error_code=f"LLM_HTTP_{resp.status_code}", phase="fast_action",
                                retryable=_sllm.is_transient_http_status(resp.status_code), attempts=attempts_made,
                                elapsed_ms=(time.perf_counter() - t0) * 1000.0, cause=body[:160],
                                provider=self.provider, model=self.cfg.model,
                            )
                        last_ended_nl = sent_finish_nl = False
                        async for line in resp.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            if (data_str := line[5:].strip()) == "[DONE]":
                                break
                            if is_anth:
                                if content := _anth.parse_anthropic_sse_event(data_str, anth_usage):
                                    if self.last_ttft_ms is None:
                                        self.last_ttft_ms = (time.perf_counter() - t0) * 1000.0
                                    yielded_any, last_ended_nl = True, content.endswith("\n")
                                    yield content
                                continue
                            try:
                                ev = json.loads(data_str)
                            except json.JSONDecodeError:
                                continue
                            if ev.get("error") is not None:
                                raise RuntimeError(f"Fast action LLM stream error: {ev['error']}")
                            if isinstance(ev.get("usage"), dict):
                                self.last_usage = ev["usage"]
                            if not (choices := ev.get("choices")):
                                continue
                            c0 = choices[0]
                            if content := (c0.get("delta") or {}).get("content"):
                                if self.last_ttft_ms is None:
                                    self.last_ttft_ms = (time.perf_counter() - t0) * 1000.0
                                yielded_any, last_ended_nl = True, content.endswith("\n")
                                yield content
                            if c0.get("finish_reason") and yielded_any and not last_ended_nl and not sent_finish_nl:
                                sent_finish_nl = last_ended_nl = True
                                yield "\n"
                        if is_anth and anth_usage:
                            self.last_usage = _anth.normalize_anthropic_usage(anth_usage)
                        if self.last_usage:
                            from .token_tracker import record_active_usage

                            record_active_usage(self.last_usage, role="executor")
                        return
            except (TimeoutError, httpx.TimeoutException) as exc:
                shared_rem = _wb.remaining_wall_s(self.deadline_monotonic)
                budget_stop = _wb.budget_exhausted(self.deadline_monotonic)
                can_retry_timeout = (
                    not yielded_any
                    and not budget_stop
                    and timeout_retries_used < FAST_ACTION_MAX_TIMEOUT_RETRIES
                    and (shared_rem is None or shared_rem >= FAST_ACTION_TIMEOUT_RETRY_MIN_BUDGET_S)
                )
                if can_retry_timeout:
                    timeout_retries_used += 1
                    wait_s = min(0.35, float(self.wall_timeout_s))
                    if shared_rem is not None:
                        wait_s = min(wait_s, max(0.0, shared_rem - 0.5))
                    _log.warning(
                        "Fast action LLM attempt timed out after %.1fs (LLM_TIMEOUT); retrying tick once (%d/%d, remaining_budget=%s)",
                        eff_timeout, timeout_retries_used, FAST_ACTION_MAX_TIMEOUT_RETRIES,
                        f"{shared_rem:.1f}s" if shared_rem is not None else "unbounded",
                    )
                    if wait_s > 0.0:
                        await asyncio.sleep(wait_s)
                    continue
                code = _wb.BUDGET_EXHAUSTED if budget_stop else "LLM_TIMEOUT"
                self.last_error_code = code
                raise _sllm.StructuredLLMError(
                    "Fast action LLM wall budget exhausted" if budget_stop else f"Fast action LLM request timed out ({type(exc).__name__})",
                    error_code=code, phase="fast_action", retryable=not budget_stop,
                    attempts=attempts_made, elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                    cause="budget_exhausted" if budget_stop else type(exc).__name__,
                    provider=self.provider, model=self.cfg.model,
                ) from exc
            except Exception as exc:
                if (
                    not yielded_any
                    and _sllm.is_transient_httpx_exc(exc)
                    and http_retries_used < self._max_retries
                    and (attempt_deadline - time.monotonic()) > 0.05
                    and not _wb.budget_exhausted(self.deadline_monotonic)
                ):
                    http_retries_used += 1
                    await asyncio.sleep(min(0.35 * http_retries_used, max(0.0, attempt_deadline - time.monotonic())))
                    continue
                if isinstance(exc, _sllm.StructuredLLMError):
                    self.last_error_code = exc.error_code
                raise

    async def reflect_low_thinking(self, messages: list[dict[str, Any]], *, repair_attempt: int = 0) -> LLMCallResult:
        eff_timeout = _wb.resolve_call_timeout(float(self.wall_timeout_s), self.deadline_monotonic)
        if eff_timeout is None:
            self.last_error_code = _wb.BUDGET_EXHAUSTED
            raise _sllm.StructuredLLMError(
                "Reflection LLM wall budget exhausted", error_code=_wb.BUDGET_EXHAUSTED,
                phase="reflection", retryable=False, elapsed_ms=0.0, cause="budget_exhausted",
                provider=self.provider, model=self.cfg.model,
            )
        from .token_tracker import token_role

        with token_role("executor"):
            content, reasoning, usage, elapsed_ms = await _sllm.post_chat_completion_with_retry(
                self._client, self._completions_endpoint(), headers_fn=self._headers,
                payload_fn=lambda: self.build_low_reflect_payload(messages, repair_attempt=repair_attempt),
                max_retries=self._max_retries, fallback_fn=self._try_http_fallback,
                error_prefix="Reflection", provider=self.provider, wall_timeout_s=eff_timeout,
                deadline_monotonic=self.deadline_monotonic, model=self.cfg.model,
            )
        self.last_usage = usage
        return LLMCallResult(content=content, reasoning_content=reasoning, elapsed_ms=elapsed_ms, usage=usage)


class ExtPostActionReflector(PostActionReflector):
    """Reflector propagating coord_space & allow_tools=False with structured self-repair."""

    def __init__(
        self, llm: DualModeLLM, *, coord_space: str = "pixel", allow_tools: bool = False,
        target_package: str = "", global_urls: dict[str, str] | None = None,
        raw_goal: str = "", execution_context_provider: Callable[[], str] | None = None,
    ) -> None:
        super().__init__(llm)
        self.coord_space, self.allow_tools = coord_space, allow_tools
        self.target_package, self.global_urls = target_package, global_urls
        self.raw_goal, self.execution_context_provider = raw_goal, execution_context_provider
        self.last_replan_requested, self.last_replan_reason = False, ""

    async def evaluate(  # type: ignore[override]
        self, *, goal: str, step: int, action_results: list[ActionResult],
        memory: SharedKVCacheMemory32K, post_action_frame: ScreenFrame | None,
        history_path: str, loop_note: str = "", history_bounds: tuple[str, str] | None = None,
        session_index: str = "", frame_warning: str = "",
        coord_space: str | None = None, allow_tools: bool | None = None,
    ) -> ReflectionReport:
        cs = coord_space or self.coord_space
        tools_on = self.allow_tools if allow_tools is None else allow_tools
        executed = "\n".join(
            f"- [{format_ts(r.finished_at)}] {r.command.raw} -> {'ok' if r.ok else 'error: ' + (r.error or 'unknown')}"
            for r in action_results
        ) or "- (no commands executed)"
        if post_action_frame is not None:
            cdesc = (
                "(Coordinates: normalized 0..1000)" if cs == "normalized"
                else f"({post_action_frame.width}x{post_action_frame.height} px; use pixel coordinates "
                f"X in 0..{post_action_frame.width}, Y in 0..{post_action_frame.height})"
            )
            fnote = f"Post-action screenshot seq={post_action_frame.seq} {cdesc} captured at {post_action_frame.ts_str} (saved in {history_path})."
        else:
            fnote = f"No new screenshot attached (full history archived in {history_path})."
        if frame_warning:
            fnote = f"{fnote}\n{frame_warning.strip()}"
        bounds_note = tool_instr = ""
        if tools_on and (session_index or history_bounds is not None):
            bounds_note = (
                f"\n{session_index}\n(Tools available via next_action_plan: `recall_history HH:MM:SS HH:MM:SS` | `run_bash <cmd>`.)"
                if session_index
                else f"\nArchived history time range: {history_bounds[0]} .. {history_bounds[1]} (Tools: `recall_history ...`, `run_bash <cmd>`.)"  # type: ignore[index]
            )
            tool_instr = "If you need earlier screenshots or local shell info, invoke `recall_history ...` or `run_bash ...` in next_action_plan. "
        plan_hint = (
            "with exact normalized coordinates (0..1000) for the immediate next step" if cs == "normalized"
            else "with exact pixel coordinates for the immediate next step"
        )
        loop_block, raw_case = (f"\nWARNING: {loop_note}\n" if loop_note else "\n"), (self.raw_goal or "").strip()
        header = (
            f"[MODE: LOW_THINK_REFLECT]\nTimestamp: {format_ts()}\nGoal: {goal}\n"
            f"Completed step: {step}\nActions executed:\n{executed}\n{fnote}{bounds_note}"
        )
        schema_line = (
            "Return strict JSON with keys: task_completed, should_continue, next_action_plan (and optional replan: bool, replan_reason: str)."
            if raw_case else "Return strict JSON with exact keys: task_completed, should_continue, next_action_plan."
        )
        compact = (
            f"{header}{loop_block}Critically verify from the screenshot whether the operational goal is achieved. "
            f"{tool_instr}Otherwise write a clear next action in next_action_plan ({plan_hint}). {schema_line}"
        )
        if not raw_case:
            llm_prompt = compact
        else:
            prog = ""
            if self.execution_context_provider is not None:
                with contextlib.suppress(Exception):
                    prog = str(self.execution_context_provider() or "").strip()
            case_blk = f"\n[Original User Case]\n{raw_case[:3000]}\n" + (f"[Execution Progress]\n{prog[:2000]}\n" if prog else "")
            body = _REPLAN_REFLECT_GUIDANCE.format(tool_instr=tool_instr, plan_hint=plan_hint, schema_line=schema_line)
            llm_prompt = f"{header}{case_blk}{loop_block}{body}"
        return await self._run_mobile_reflect_turn(
            prompt=compact, llm_prompt=llm_prompt, memory=memory, frame=post_action_frame, tag_prefix=f"reflect_step_{step}"
        )

    async def _run_mobile_reflect_turn(
        self, *, prompt: str, llm_prompt: str | None = None, memory: SharedKVCacheMemory32K,
        frame: ScreenFrame | None, tag_prefix: str,
    ) -> ReflectionReport:
        wrapped = _wrap_mobile_frame(frame) if frame is not None else None
        if wrapped is not None and not wrapped.jpeg_bytes:
            wrapped = None
        use_ephemeral = bool(llm_prompt and llm_prompt != prompt) and not bool(
            getattr(self.llm, "stateful_kv", False)
        )
        evicted = memory.append_user(prompt if use_ephemeral else (llm_prompt or prompt), frame=wrapped, tag=f"{tag_prefix}_prompt")
        messages = list(memory.messages())
        if use_ephemeral and llm_prompt and messages:
            last_msg = dict(messages[-1])
            content = last_msg.get("content")
            if isinstance(content, str):
                last_msg["content"] = llm_prompt
            elif isinstance(content, list):
                last_msg["content"] = [
                    {**p, "text": llm_prompt} if isinstance(p, dict) and p.get("type") == "text" else p for p in content
                ]
            messages[-1] = last_msg
        reflect_fn = self.llm.reflect_low_thinking
        supports_repair = isinstance(self.llm, ExtDualModeLLM)
        if not supports_repair:
            with contextlib.suppress(TypeError, ValueError):
                params = inspect.signature(reflect_fn).parameters
                supports_repair = "repair_attempt" in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        total_elapsed, last_usage, last_reasoning = 0.0, {}, ""

        async def _invoke(attempt_msgs: list[dict[str, Any]], att: int) -> tuple[str, str, dict[str, Any]]:
            nonlocal total_elapsed, last_usage, last_reasoning
            res: LLMCallResult = await (reflect_fn(attempt_msgs, repair_attempt=att) if supports_repair else reflect_fn(attempt_msgs))
            total_elapsed += float(res.elapsed_ms or 0.0)
            last_usage, last_reasoning = res.usage or {}, res.reasoning_content or ""
            return res.content, res.reasoning_content, last_usage

        try:
            rep = await _sllm.run_structured_repair_loop(
                base_messages=messages, invoke=_invoke, validator=validate_reflection_payload,
                max_repair_rounds=_sllm.DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS, error_prefix="Reflection",
                extra_repair_hint="必须包含布尔字段 `task_completed`、`should_continue` 和非空字符串 `next_action_plan`（可选 `replan` 与 `replan_reason`；`replan=true` 时必须提供非空 `replan_reason`）。",
            )
            decision, replan_flag, replan_reason = rep.value
            reply = rep.raw_content.strip() or decision.model_dump_json()
        except ValueError as exc:
            replan_flag, replan_reason = False, ""
            decision = ReflectionDecision(
                task_completed=False, should_continue=False,
                next_action_plan=f"reflection validation failed after {_sllm.DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS} repair rounds: {exc}",
            )
            reply = decision.model_dump_json()
        except _sllm.StructuredLLMError as exc:
            replan_flag, replan_reason = False, ""
            decision = ReflectionDecision(
                task_completed=False, should_continue=False,
                next_action_plan=f"reflection LLM error ({exc.error_code}): {str(exc)[:160]}",
            )
            reply = decision.model_dump_json()
        except BaseException:
            memory.append_assistant(
                '{"task_completed": false, "should_continue": false, "next_action_plan": "interrupted"}',
                tag=f"{tag_prefix}_interrupted",
            )
            raise
        memory.record_usage(last_usage)
        self.last_replan_requested, self.last_replan_reason = replan_flag, replan_reason
        memory.append_assistant(reply, tag=f"{tag_prefix}_reply")
        return ReflectionReport(
            decision=decision, raw_content=reply, reasoning_content=last_reasoning,
            elapsed_ms=total_elapsed, usage=last_usage, messages_sent=len(messages), evicted_before_call=evicted,
        )


def _detect_mobile_cycle(
    sigs: list[str], verbs_history: list[frozenset[str]], transitioned_history: list[bool] | None = None
) -> int:
    if not sigs:
        return 0
    scroll_like_last = bool(verbs_history) and bool(verbs_history[-1]) and verbs_history[-1].issubset(_SCROLL_LIKE_VERBS)
    if scroll_like_last and transitioned_history and any(transitioned_history[-4:]):
        # Repeated scroll/swipe gestures while frames keep changing are not a loop signal.
        return 0
    if len(sigs) >= 2 and sigs[-1] == sigs[-2]:
        parts = [p.strip() for p in sigs[-1].split("|") if p.strip()]
        scroll_like = bool(verbs_history[-1]) and verbs_history[-1].issubset(_SCROLL_LIKE_VERBS)
        back_like = bool(parts) and all(p in ("back", "press back") for p in parts)
        changed_recent = bool(transitioned_history and transitioned_history[-1])
        if scroll_like:
            # Repeated scrolls are only a loop signal when frames actually stop changing.
            if len(sigs) >= 4 and sigs[-4:] == [sigs[-1]] * 4 and not any(transitioned_history[-4:] if transitioned_history else ()):
                return 1
            if not changed_recent:
                return 1
        else:
            if not (back_like or changed_recent):
                return 1
            if len(sigs) >= 4 and sigs[-4:] == [sigs[-1]] * 4:
                return 1
    for k in (2, 3, 4, 5):
        if len(sigs) >= 2 * k and sigs[-k:] == sigs[-2 * k : -k]:
            return k
    if transitioned_history is None or len(transitioned_history) != len(sigs):
        return 0
    if len(sigs) >= 3 and not any(transitioned_history[-3:]):
        pts: list[tuple[str, float, float]] = []
        for s in sigs[-3:]:
            ps = s.strip().lower().replace(",", " ").split()
            if "|" not in s and len(ps) >= 3 and ps[0] in _POINTER_JITTER_VERBS:
                with contextlib.suppress(ValueError):
                    pts.append((ps[0], float(ps[1]), float(ps[2])))
        if len(pts) == 3:
            v3 = {p[0] for p in pts}
            if v3.issubset({"move", "hover"}) or v3.issubset({"click", "tap"}):
                lim = 32.0 if v3.issubset({"move", "hover"}) else 24.0
                if (max(p[1] for p in pts) - min(p[1] for p in pts)) <= lim and (
                    max(p[2] for p in pts) - min(p[2] for p in pts)
                ) <= lim:
                    return 3
    if len(sigs) >= 4 and len(verbs_history) >= 4 and not any(transitioned_history[-4:]):
        last4 = verbs_history[-4:]
        if all(v and v.issubset({"drag", "swipe", "scroll", "wait"}) for v in last4) and (
            sum(1 for v in last4 if v & {"drag", "swipe", "scroll"}) >= 2
        ):
            return 4
    return 0
