"""LLM, reflector, frame, history, and cycle-detection hooks over upstream skydive_agent."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import inspect
import json
import time
from collections.abc import AsyncIterator, Sequence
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
from skydive_agent.llm import client as _upstream_llm_client
from skydive_agent.llm.client import LLMCallResult, UnifiedDualModeLLM
from skydive_agent.types import ActionResult, ReflectionDecision, ScreenFrame

from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.devices.protocol import extract_frame_target_meta

from . import credentials as _cr
from . import structured_llm as _sllm
from .parser_ext import parse_mobile_action_line
from .profiles import ModelProfile, resolve_profile

_GUARDS_INSTALLED = False
_ORIG_ESTIMATE_IMAGE_TOKENS = ScreenFrame.estimate_image_tokens
_SCROLL_LIKE_VERBS = frozenset({"scroll", "swipe"})
_POINTER_JITTER_VERBS = frozenset({"move", "hover", "click", "tap"})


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
    plan = m.next_action_plan.strip()
    replan_flag = bool(m.replan)
    replan_reason = (m.replan_reason or "").strip()
    if m.task_completed and m.should_continue:
        raise ValueError("Self-consistency error: task_completed=true cannot have should_continue=true.")
    if replan_flag and m.task_completed:
        raise ValueError("Self-consistency error: replan=true cannot have task_completed=true.")
    if replan_flag and not replan_reason:
        raise ValueError("replan=true requires a non-empty replan_reason string.")
    if not m.task_completed and not replan_flag and not plan:
        raise ValueError("Field next_action_plan must be non-empty when task_completed=false.")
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
    """HistoryStore subclass masking secrets before disk persistence and preserving frame metadata."""

    def __init__(
        self,
        runs_dir: str | Path = "runs",
        session_id: str | None = None,
        *,
        include_legacy_sessions: bool = False,
        secrets: Sequence[str] = (),
    ) -> None:
        self._secrets: list[str] = [s for s in secrets if s]
        super().__init__(runs_dir, session_id=session_id, include_legacy_sessions=include_legacy_sessions)

    def add_secrets(self, secrets: Sequence[str]) -> None:
        self._secrets.extend(s for s in secrets if s and s not in self._secrets)

    def _append_line(self, line: str) -> None:
        super()._append_line(_cr.mask_secrets(line, tuple(self._secrets)))

    def _append_event(self, kind: str, *, ts: float | None = None, **fields: Any) -> None:
        super()._append_event(kind, ts=ts, **_cr.redact_value(fields, tuple(self._secrets)))

    def save_frame(self, frame: ScreenFrame, *, label: str = "frame") -> ScreenFrame:
        saved = super().save_frame(frame, label=label)
        tg, tid = extract_frame_target_meta(frame)
        if tg is not None or tid is not None or isinstance(frame, MobileScreenFrame):
            return MobileScreenFrame(
                jpeg_bytes=saved.jpeg_bytes,
                width=saved.width,
                height=saved.height,
                seq=saved.seq,
                ts=saved.ts,
                mime_type=saved.mime_type,
                saved_path=saved.saved_path,
                display_bounds=saved.display_bounds,
                display_id=saved.display_id,
                target_generation=tg,
                target_id=tid,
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
            jpeg_bytes=frame.jpeg_bytes,
            width=frame.width,
            height=frame.height,
            seq=frame.seq,
            ts=frame.ts,
            mime_type=frame.mime_type,
            saved_path=frame.saved_path,
            display_bounds=d_bounds,
            display_id=d_id,
            target_generation=tg,
            target_id=tid,
        )
    s = ensure_jpeg_frame(frame) if (not frame.jpeg_bytes and getattr(frame, "rgb", None)) else frame
    return MobileScreenFrame(
        jpeg_bytes=s.jpeg_bytes,
        width=s.width,
        height=s.height,
        seq=s.seq,
        ts=s.ts,
        mime_type=s.mime_type,
        saved_path=s.saved_path,
        display_bounds=getattr(s, "display_bounds", d_bounds),
        display_id=getattr(s, "display_id", d_id),
        target_generation=tg,
        target_id=tid,
    )


async def _exec_with_target_gen(
    executor: Any,
    cmd: Any,
    frame: ScreenFrame | None,
    target_gen: int | None,
) -> ActionResult:
    fn = executor.execute
    if target_gen is not None:
        with contextlib.suppress(TypeError, ValueError):
            ps = inspect.signature(fn).parameters
            if "expected_target_generation" in ps or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in ps.values()):
                return await fn(cmd, frame, expected_target_generation=target_gen)
    return await fn(cmd, frame)


class ExtDualModeLLM(UnifiedDualModeLLM):
    """Standard OpenAI-compatible DualModeLLM with explicit ``stateful_kv`` gating (never guessed from IP)."""

    def __init__(
        self,
        cfg: LLMConfig,
        *,
        http_client: httpx.AsyncClient | None = None,
        session_id: str | None = None,
        profile: ModelProfile | None = None,
        stateful_kv: bool = False,
        max_retries: int = 2,
    ) -> None:
        install_upstream_guards()
        self.profile = profile or resolve_profile(cfg.dialect, cfg.model)
        self.stateful_kv = bool(stateful_kv)
        self._max_retries = max(0, max_retries)
        from .token_tracker import make_httpx_usage_hook

        client = http_client or httpx.AsyncClient(
            timeout=httpx.Timeout(cfg.timeout_s, connect=10.0),
            trust_env=False,
            proxy=_cr.resolve_http_proxy(cfg.base_url or ""),
            event_hooks={"response": [make_httpx_usage_hook()]},
        )
        super().__init__(cfg, http_client=client, session_id=session_id)
        self._owns_client = http_client is None

    def _supports_template_kwargs(self) -> bool:
        """Emit ``chat_template_kwargs`` ONLY when ``stateful_kv=True`` or ``dialect == 'qwen4'``."""
        return bool(self.stateful_kv or (self.cfg.dialect or "").strip().lower() == "qwen4")

    def _headers(self) -> dict[str, str]:
        return _cr.build_llm_headers(self.cfg.base_url, self.cfg.api_key() or "", extra=super()._headers(), model=self.cfg.model)

    def _completions_endpoint(self) -> str:
        return f"{sanitize_ascii_field(self.cfg.base_url).rstrip('/')}/chat/completions"

    def build_fast_action_payload(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        extras = self.profile.build_fast_extras() if self._supports_template_kwargs() else {}
        return {
            "model": self.cfg.model,
            "messages": messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": self.profile.fast_max_tokens,
            "temperature": self.profile.fast_temperature,
            **extras,
        }

    def build_low_reflect_payload(self, messages: list[dict[str, Any]], *, repair_attempt: int = 0) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self.cfg.model,
            "messages": messages,
            "stream": False,
            "response_format": {"type": "json_object"},
        }
        if repair_attempt > 0:
            payload.update(
                _sllm.build_reasoning_payload_fields(
                    base_url=self.cfg.base_url or "",
                    model=self.cfg.model or "",
                    dialect=self.cfg.dialect or "",
                    attempt=repair_attempt,
                    initial_reasoning="low",
                    initial_max_tokens=self.profile.reflect_max_tokens,
                    stateful_kv=self.stateful_kv,
                )
            )
            if not self._supports_template_kwargs():
                payload.pop("chat_template_kwargs", None)
        else:
            payload["temperature"] = self.profile.reflect_temperature
            payload["max_tokens"] = self.profile.reflect_max_tokens
            if self._supports_template_kwargs():
                payload.update(self.profile.build_reflect_extras())
        return payload

    async def stream_fast_action(self, messages: list[dict[str, Any]]) -> AsyncIterator[str]:
        self.last_usage, self.last_ttft_ms = {}, None
        t0 = time.perf_counter()
        endpoint = self._completions_endpoint()
        total_attempts = self._max_retries + 1
        for attempt in range(total_attempts):
            yielded_any = False
            try:
                async with self._client.stream(
                    "POST", endpoint, headers=self._headers(), json=self.build_fast_action_payload(messages)
                ) as resp:
                    if _sllm.is_transient_http_status(resp.status_code) and attempt + 1 < total_attempts:
                        await resp.aread()
                        await asyncio.sleep(0.35 * (attempt + 1))
                        continue
                    if resp.status_code >= 400:
                        body = (await resp.aread()).decode("utf-8", errors="replace")[:300]
                        raise RuntimeError(f"Fast action LLM HTTP {resp.status_code}: {body}")
                    last_ended_nl = sent_finish_nl = False
                    async for line in resp.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        if (data_str := line[5:].strip()) == "[DONE]":
                            break
                        try:
                            ev = json.loads(data_str)
                        except json.JSONDecodeError:
                            continue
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
                    if self.last_usage:
                        from .token_tracker import record_active_usage

                        record_active_usage(self.last_usage)
                    return
            except Exception as exc:
                if not yielded_any and _sllm.is_transient_httpx_exc(exc) and attempt + 1 < total_attempts:
                    await asyncio.sleep(0.35 * (attempt + 1))
                    continue
                raise

    async def reflect_low_thinking(self, messages: list[dict[str, Any]], *, repair_attempt: int = 0) -> LLMCallResult:
        content, reasoning, usage, elapsed_ms = await _sllm.post_chat_completion_with_retry(
            self._client,
            self._completions_endpoint(),
            headers_fn=self._headers,
            payload_fn=lambda: self.build_low_reflect_payload(messages, repair_attempt=repair_attempt),
            max_retries=self._max_retries,
            error_prefix="Reflection",
        )
        return LLMCallResult(content=content, reasoning_content=reasoning, elapsed_ms=elapsed_ms, usage=usage)


class ExtPostActionReflector(PostActionReflector):
    """Reflector validating strict JSON schema with bounded self-repair."""

    def __init__(self, llm: Any) -> None:
        super().__init__(llm)
        self.last_replan_requested = False
        self.last_replan_reason = ""

    async def evaluate(
        self,
        *,
        goal: str,
        step: int,
        action_results: list[ActionResult],
        memory: Any,
        post_action_frame: ScreenFrame | None = None,
        history_path: str = "",
        loop_note: str = "",
        coord_space: str = "pixel",
        allow_tools: bool = False,
    ) -> ReflectionReport:
        del history_path, coord_space, allow_tools
        self.last_replan_requested = False
        self.last_replan_reason = ""
        summary = ", ".join(f"{r.command.raw} -> {'OK' if r.ok else r.error}" for r in action_results) or "(none)"
        note = f"\n{loop_note}" if loop_note else ""
        prompt = (
            f"[MODE: LOW_THINK_REFLECT]\nGoal: {goal}\nStep: {step}\nActions: {summary}{note}\n"
            'Return strict JSON: {"task_completed": bool, "should_continue": bool, '
            '"next_action_plan": string, "replan": bool, "replan_reason": string}.'
        )
        wrapped = _wrap_mobile_frame(post_action_frame) if post_action_frame is not None else None
        evicted = memory.append_user(prompt, frame=wrapped, tag="reflect_prompt") or 0
        messages = memory.messages()
        total_elapsed = 0.0
        last_usage: dict[str, Any] = {}
        last_reasoning = ""
        supports_repair = isinstance(self.llm, ExtDualModeLLM)

        async def _invoke(attempt_msgs: list[dict[str, Any]], att: int) -> tuple[str, str, dict[str, Any]]:
            nonlocal total_elapsed, last_usage, last_reasoning
            res: LLMCallResult = await (
                self.llm.reflect_low_thinking(attempt_msgs, repair_attempt=att)
                if supports_repair
                else self.llm.reflect_low_thinking(attempt_msgs)
            )
            total_elapsed += float(res.elapsed_ms or 0.0)
            last_usage = res.usage or {}
            last_reasoning = res.reasoning_content or ""
            return res.content, res.reasoning_content, last_usage

        try:
            rep = await _sllm.run_structured_repair_loop(
                base_messages=messages,
                invoke=_invoke,
                validator=validate_reflection_payload,
                max_repair_rounds=_sllm.DEFAULT_INTERACTIVE_MAX_REPAIR_ROUNDS,
                error_prefix="Reflection",
            )
            decision, replan_flag, replan_reason = rep.value
            reply = rep.raw_content.strip() or decision.model_dump_json()
        except ValueError as exc:
            replan_flag, replan_reason = False, ""
            decision = ReflectionDecision(
                task_completed=False,
                should_continue=False,
                next_action_plan=f"reflection validation failed: {exc}",
            )
            reply = decision.model_dump_json()
        memory.record_usage(last_usage)
        self.last_replan_requested = replan_flag
        self.last_replan_reason = replan_reason
        memory.append_assistant(reply, tag="reflect_reply")
        return ReflectionReport(
            decision=decision,
            raw_content=reply,
            reasoning_content=last_reasoning,
            elapsed_ms=total_elapsed,
            usage=last_usage,
            messages_sent=len(messages),
            evicted_before_call=evicted,
        )


def _detect_mobile_cycle(
    sigs: list[str],
    verbs_history: list[frozenset[str]],
    transitioned_history: list[bool] | None = None,
) -> int:
    if not sigs:
        return 0
    if len(sigs) >= 2 and sigs[-1] == sigs[-2]:
        exempt = bool(verbs_history[-1]) and verbs_history[-1].issubset(_SCROLL_LIKE_VERBS)
        if not (exempt or bool(transitioned_history and transitioned_history[-1])):
            return 1
        if len(sigs) >= 4 and sigs[-4:] == [sigs[-1]] * 4:
            return 1
    for k in (2, 3, 4, 5):
        if len(sigs) >= 2 * k and sigs[-k:] == sigs[-2 * k : -k]:
            return k
    if transitioned_history and len(sigs) >= 3 and not any(transitioned_history[-3:]):
        pts: list[tuple[str, float, float]] = []
        for s in sigs[-3:]:
            ps = s.strip().lower().replace(",", " ").split()
            if "|" not in s and len(ps) >= 3 and ps[0] in _POINTER_JITTER_VERBS:
                with contextlib.suppress(ValueError):
                    pts.append((ps[0], float(ps[1]), float(ps[2])))
        if (
            len(pts) == 3
            and ({p[0] for p in pts}.issubset({"click", "tap"}) or {p[0] for p in pts}.issubset({"move", "hover"}))
            and (max(p[1] for p in pts) - min(p[1] for p in pts)) <= 24.0
            and (max(p[2] for p in pts) - min(p[2] for p in pts)) <= 24.0
        ):
            return 3
    return 0
