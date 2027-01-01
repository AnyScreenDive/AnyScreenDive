"""Pure async SidecarAuditor verifying checkpoint frames against `assert_spec` without blocking execution."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import logging
import os
import re
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import httpx
from skydive_agent.types import ScreenFrame

from skydive_ext.devices import settle as _st
from skydive_ext.devices.h264_decoder import ensure_jpeg_frame
from skydive_ext.report.schema import AuditResult

from . import _wall_budget as _wb
from . import credentials as _cr
from . import cross_stage_ledger as _csl
from . import roi_review as _roi
from . import structured_llm as _sllm
from . import temporal_audit as _ta
from ._audit_payload import _is_retryable_audit_exc, _parse_audit_json, validate_audit_payload
from .audit_prompts import (
    AUDIT_MULTI_ASSERT_SYSTEM_PROMPT,
    AUDIT_MULTI_ASSERT_SYSTEM_PROMPT_EN,
    AUDIT_TIER1_SYSTEM_PROMPT,
    AUDIT_TIER1_SYSTEM_PROMPT_EN,
    AUDIT_TIER2_SYSTEM_PROMPT,
    AUDIT_TIER2_SYSTEM_PROMPT_EN,
    WEB_AUDIT_URL_RULE_EN,
    WEB_AUDIT_URL_RULE_ZH,
)

_frame_gray_thumb = _ta.frame_gray_thumb
_has_temporal_regression = _ta.has_temporal_regression
_is_explicit_peak_entry = _ta.is_explicit_peak_entry
_sample_timeline_frames = _ta.sample_timeline_frames
_thumb_diff_metrics = _ta.thumb_diff_metrics

DEFAULT_AUDIT_TIMEOUT_S = 35.0
DEFAULT_MIN_TIER2_BUDGET_S = 20.0
DEFAULT_TIER2_STRONG_MODEL = ""
DEFAULT_TIER2_FALLBACK_MODEL = ""
_log = logging.getLogger(__name__)

_LONG_DIGITS_RE = re.compile(r"(?<!\d)\d{10,36}(?!\d)")
_MONEY_RE = re.compile(r"(?:¥\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*元)")
_WEB_AUDIT_URL_RULE = WEB_AUDIT_URL_RULE_ZH


def _extract_facts(text: str) -> list[str]:
    return list(dict.fromkeys([*_LONG_DIGITS_RE.findall(text), *(m.replace(" ", "") for m in _MONEY_RE.findall(text))]))


def _normalize_fact_text(text: Any) -> str:
    return "".join(ch for ch in str(text or "").lower() if ch.isalnum())


def _fact_verified_by_key_points(
    extract: Mapping[str, Any], kps: Sequence[Mapping[str, Any]] | None, *, stage_verified: bool = False
) -> bool:
    """Decide one ledger fact's verification independently from the whole-stage verdict."""
    if stage_verified:
        return True
    value = _normalize_fact_text(extract.get("value"))
    if not value:
        return False
    for kp in kps or ():
        if kp.get("ok") is not True:
            continue
        hay = _normalize_fact_text(" ".join(str(kp.get(k) or "") for k in ("point", "observed", "evidence")))
        if value.isdigit():
            if re.search(rf"(?<!\d){re.escape(value)}(?!\d)", hay):
                return True
        elif value in hay:
            return True
    return False


def _is_blank_observed_frame(frame: ScreenFrame | None) -> bool:
    if frame is None:
        return True
    with contextlib.suppress(Exception):
        gate = _st.MotionGate()
        return bool(gate.is_interior_blank_screen(frame) or gate.is_visual_blank_screen(frame))
    return False


def _pick_ledger_frame_path(
    usable_frames: Sequence[tuple[int, str, ScreenFrame | None]],
    kps: Sequence[Mapping[str, Any]] | None,
    frame_index: int | None,
    fallback: str,
) -> tuple[str, ScreenFrame | None]:
    if isinstance(frame_index, int) and not isinstance(frame_index, bool):
        for idx, fp, fr in usable_frames:
            if idx == frame_index and fp:
                return fp, fr
    for kp in reversed(list(kps or ())):
        fp = str(kp.get("frame_path") or "").strip()
        if not fp:
            continue
        for _, path, fr in usable_frames:
            if path == fp:
                return fp, fr
    if usable_frames:
        _, fp, fr = usable_frames[-1]
        return fp, fr
    return str(fallback or "").strip(), None


def _is_valid_image_bytes(data: bytes | None) -> bool:
    return bool(data and len(data) >= 4 and ((data[:2] == b"\xff\xd8" and data[-2:] == b"\xff\xd9") or data[:8] == b"\x89PNG\r\n\x1a\n" or (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP")))


def _frame_to_data_url(frame: ScreenFrame, *, max_edge: int = 1470, quality: int = 65) -> str:
    ready = ensure_jpeg_frame(frame, max_edge=max_edge, quality=quality)
    return f"data:{ready.mime_type or 'image/jpeg'};base64,{base64.b64encode(ready.jpeg_bytes).decode('ascii')}"


def frame_content_sha1(frame: ScreenFrame, *, max_edge: int = 1470, quality: int = 65) -> str:
    ready = ensure_jpeg_frame(frame, max_edge=max_edge, quality=quality)
    return hashlib.sha1(getattr(ready, "jpeg_bytes", b"") or b"").hexdigest()


def dedup_frames_by_sha1(
    frames: list[ScreenFrame], labels: list[str] | None, *, max_edge: int = 1470, quality: int = 65,
    drop_hash: str | None = None,
) -> tuple[list[ScreenFrame], list[str] | None]:
    """Drop duplicate image payloads by content SHA1 while keeping the LAST occurrence (final frame wins)."""
    has_labels = labels is not None and len(labels) == len(frames)
    items: list[tuple[ScreenFrame, str | None, str]] = []
    for i, fr in enumerate(frames):
        h = frame_content_sha1(fr, max_edge=max_edge, quality=quality)
        if drop_hash and h == drop_hash:
            continue
        items = [it for it in items if it[2] != h]
        items.append((fr, labels[i] if has_labels else None, h))
    kept = [it[0] for it in items]
    return (kept, [str(it[1] or "") for it in items]) if has_labels else (kept, None)


def _accumulate_usage(
    sink: dict[str, Any] | None, usage: dict[str, Any] | None, elapsed_ms: float, model: str = ""
) -> None:
    if sink is None:
        return
    totals = sink.setdefault("usage", {})
    for key, val in (usage or {}).items():
        if isinstance(val, int | float) and not isinstance(val, bool):
            totals[key] = totals.get(key, 0) + val
    sink["elapsed_ms"] = round(float(sink.get("elapsed_ms") or 0.0) + float(elapsed_ms or 0.0), 1)
    sink["calls"] = int(sink.get("calls") or 0) + 1
    if model:
        sink["model"] = model


class SidecarAuditor:
    """Async bounded visual auditor sharing zero mutable state with MiniSkydive's execution loop."""

    def __init__(
        self, *, run_id: str = "run", base_url: str | None = None, api_key: str | None = None,
        model: str | None = None, dialect: str = "", provider: str = "", slot_id: int | None = None, concurrency: int = 4,
        enabled: bool = True, max_edge: int = 1470, quality: int = 65, defer_until_drain: bool = False,
        client: httpx.AsyncClient | None = None, timeout_s: float = DEFAULT_AUDIT_TIMEOUT_S, on_result: Any | None = None,
        raw_goal: str = "", run_context: dict[str, Any] | None = None,
        stage_outline: list[dict[str, Any]] | None = None, tier2_model: str | None = None,
        fallback_model: str | None = None,
        thinking_level: str | None = None, transient_retries: int = 2, transient_retry_delay_s: float = 0.6,
        stateful_kv: bool | None = None, min_tier2_budget_s: float = DEFAULT_MIN_TIER2_BUDGET_S,
        ledger: _csl.CrossStageLedger | None = None, reporter: Any | None = None, run_dir: str | Path | None = None,
        deadline_monotonic: float | None = None,
    ) -> None:
        self.run_id, self.enabled, self.defer_until_drain = run_id, enabled, defer_until_drain
        self._timeout_s = max(0.0, float(timeout_s))
        self._min_tier2_budget_s = max(0.0, float(min_tier2_budget_s))
        self._deadline_monotonic = float(deadline_monotonic) if deadline_monotonic is not None else None
        proxy_target = base_url or os.environ.get("ANYSCREENDIVE_LLM_BASE_URL") or os.environ.get("SKYDIVE_STRONG_BASE_URL") or os.environ.get("OPENAI_BASE_URL") or ""
        self._stateful_kv = _cr.resolve_stateful_kv(
            explicit=stateful_kv,
            base_url=proxy_target,
            model=model or "",
            dialect=dialect,
        )
        self._provider = _cr.resolve_llm_provider(provider)
        self._base_url, self._api_key, self._model, self._tier2_model = base_url, api_key, model, tier2_model
        self._fallback_model = fallback_model
        self._thinking_level = _sllm.normalize_thinking_level(thinking_level)
        self._transient_retries, self._transient_retry_delay_s = max(0, int(transient_retries)), max(0.0, float(transient_retry_delay_s))
        self._dialect, self._slot_id, self._max_edge, self._quality = dialect, slot_id, max_edge, quality
        self._resolved: tuple[str, str, str] | None = None
        self._semaphore, self._owns_client = asyncio.Semaphore(max(1, concurrency)), client is None
        self._client = client or httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s, connect=10.0),
            trust_env=False,
            proxy=_cr.resolve_http_proxy(proxy_target),
        )
        self._on_result, self._reporter, self._run_dir = on_result, reporter, run_dir
        self._tasks: list[asyncio.Task[AuditResult]] = []
        self._tasks_by_stage: dict[int, asyncio.Task[AuditResult]] = {}
        self._deferred: list[dict[str, Any]] = []
        self._results: list[AuditResult] = []
        self._cancelled_stages: set[int] = set()
        self._pending_stages: set[int] = set()
        self._stage_started_perf: dict[int, float] = {}
        self._stage_frame_paths: dict[int, list[str]] = {}
        self._tier1_cache: dict[int, dict[str, Any]] = {}
        self._verified_facts: dict[str, str] = {}
        self._stage_done: dict[int, asyncio.Event] = {}
        self.ledger = ledger if ledger is not None else _csl.CrossStageLedger(run_dir=run_dir)
        self._raw_goal = str(raw_goal or "").strip()
        self._run_context = dict(run_context) if run_context else {}
        self._stage_outline = [dict(i) for i in (stage_outline or ()) if isinstance(i, dict)]

    def _job_deadline(self, *, now: float | None = None) -> float:
        """Absolute monotonic deadline shared by one audit job's repair/retry loops."""
        t = time.monotonic() if now is None else float(now)
        caps = [t + self._timeout_s]
        if self._deadline_monotonic is not None:
            caps.append(self._deadline_monotonic)
        return min(caps)

    def _can_start_tier2(self, job_deadline: float) -> tuple[bool, float]:
        rem = _wb.remaining_wall_s(job_deadline)
        if rem is None:
            return True, 0.0
        return rem >= self._min_tier2_budget_s, rem

    def set_run_context(
        self, *, raw_goal: str | None = None, run_context: dict[str, Any] | None = None,
        stage_outline: list[dict[str, Any]] | None = None,
    ) -> None:
        if raw_goal is not None:
            self._raw_goal = str(raw_goal).strip()
        if run_context is not None:
            self._run_context = dict(run_context)
        if stage_outline is not None:
            self._stage_outline = [dict(i) for i in stage_outline if isinstance(i, dict)]

    def _is_english(self, fallback_text: str = "") -> bool:
        ref = self._raw_goal or fallback_text
        return bool(ref and not _cr.has_cjk(ref))

    def _build_global_context_block(self, current_stage_index: int) -> str:
        en = self._is_english()
        sections: list[str] = []
        if self._run_context:
            parts = [str(self._run_context.get("platform") or "").strip()]
            parts.extend(f"{k}={v}" for k in ("env", "swimlane") if (v := str(self._run_context.get(k) or "").strip()))
            if clean := [p for p in parts if p]:
                sections.append(("Environment: " if en else "运行环境：") + " · ".join(clean))
        if self._raw_goal:
            g = self._raw_goal.strip()
            sections.append(f"{'Original goal: ' if en else '原始用例：'}{g[:600].rstrip() + '…' if len(g) > 600 else g}")
        if self._stage_outline:
            lines = [
                f"- S{it.get('index')} {('[assert]' if en else '[含断言]') if it.get('has_assert') else ('[action]' if en else '[操作]')} "
                f"{str(it.get('action') or '').strip()}{(' <- current' if en else ' ← 当前') if it.get('index') == current_stage_index else ''}"
                for it in self._stage_outline
            ]
            sections.append(("Stage outline:\n" if en else "全局阶段概览：\n") + "\n".join(lines))
        return "\n".join(sections)

    @staticmethod
    def _format_frame_label_items(selected_timeline: list[dict[str, Any]]) -> list[str]:
        out: list[str] = []
        for i, e in enumerate(selected_timeline):
            bits: list[str] = []
            if isinstance(off_ms := e.get("offset_ms"), (int, float)):
                bits.append(f"+{max(0.0, float(off_ms)) / 1000.0:.1f}s")
            else:
                if isinstance(vts := e.get("video_time_ms"), (int, float)):
                    bits.append(f"t={vts / 1000.0:.1f}s")
                if act := str(e.get("action") or "").strip():
                    bits.append(act)
            if url := str(e.get("url") or "").strip():
                bits.append(url if len(url) <= 40 else "…" + url[-39:])
            out.append(f"F{i + 1}({' · '.join(bits)})" if bits else f"F{i + 1}")
        return out

    def _record_prompt(self, name: str, content: str, *, stage_index: int | None = None, meta: dict[str, Any] | None = None) -> None:
        if self._reporter is None or not callable(rec := getattr(self._reporter, "record_prompt", None)):
            return
        with contextlib.suppress(Exception):
            rec(name, content, stage_index=stage_index, meta=meta)

    @classmethod
    def _format_frame_legend(cls, selected_timeline: list[dict[str, Any]]) -> str:
        return ", ".join(cls._format_frame_label_items(selected_timeline))

    def _effective_jpeg_quality(self) -> int:
        return max(self._quality, 80) if str(self._run_context.get("platform") or "").strip().lower() == "web" else self._quality

    @property
    def pending_stage_indices(self) -> list[int]:
        return sorted(self._pending_stages)

    def _resolve_tier2_model(self, _base_url: str, primary_model: str) -> str:
        from skydive_ext.extensions import get_active_extension

        ap = get_active_extension().auditor_policy
        ext_default = ap.tier2_strong_model if ap is not None else ""
        eff = str(self._tier2_model or os.environ.get("SKYDIVE_AUDIT_TIER2_MODEL") or ext_default or DEFAULT_TIER2_STRONG_MODEL).strip()
        return eff or primary_model

    def _resolve_tier2_fallback_model(self) -> str:
        from skydive_ext.extensions import get_active_extension

        if explicit := str(self._fallback_model or os.environ.get("SKYDIVE_AUDIT_TIER2_FALLBACK_MODEL") or "").strip():
            return explicit
        ap = get_active_extension().auditor_policy
        if ap is not None and ap.resolve_tier2_fallback_model is not None:
            base_url, _, primary_model = self._creds()
            if (resolved := ap.resolve_tier2_fallback_model(base_url, primary_model, self._owns_client)) is not None:
                return str(resolved).strip()
        ext_fb = ap.tier2_fallback_model if ap is not None else ""
        return str(ext_fb or DEFAULT_TIER2_FALLBACK_MODEL).strip()

    def _has_distinct_tier2_model(self) -> bool:
        base_url, _, primary_model = self._creds()
        return self._resolve_tier2_model(base_url, primary_model) != primary_model

    def _creds(self) -> tuple[str, str, str]:
        if self._resolved is None:
            self._resolved = _cr.resolve_llm_credentials(
                api_key=self._api_key, base_url=self._base_url, model=self._model,
                dialect=self._dialect, provider=self._provider, require_key=self._owns_client,
            )
        return self._resolved

    def completed_results(self) -> list[AuditResult]:
        return sorted((r for r in self._results if r.stage_index not in self._cancelled_stages), key=lambda r: r.stage_index)

    def cancel_stages(self, stage_indices: set[int] | list[int]) -> None:
        if not (targets := {int(s) for s in stage_indices}):
            return
        self._cancelled_stages.update(targets)
        self._deferred = [j for j in self._deferred if int(j.get("stage_index", -1)) not in targets]
        for s in targets:
            self._pending_stages.discard(s)
            self._stage_frame_paths.pop(s, None)
            self._tier1_cache.pop(s, None)
            if (ev := self._stage_done.get(s)) is not None:
                ev.set()
            if (t := self._tasks_by_stage.pop(s, None)) is not None and not t.done():
                t.cancel()

    def enqueue(
        self, *, stage_index: int, action: str, assert_spec: str, frame: ScreenFrame | None,
        context_frames: list[ScreenFrame] | None = None, frame_paths: list[str] | None = None,
        extra_facts: dict[str, str] | None = None, sub_assertions: list[str] | None = None,
        sub_actions: list[str] | None = None, sub_assertion_anchors: list[int] | None = None,
        timeline_frames: list[dict[str, Any]] | None = None, native_frame: ScreenFrame | None = None,
        native_frame_path: str | None = None, wait_for_prior: bool | None = None,
    ) -> None:
        clean_subs = [str(s).strip() for s in (sub_assertions or ()) if str(s).strip()]
        spec, fpaths = assert_spec.strip() or "；".join(clean_subs), list(frame_paths or ())
        if not self.enabled or not spec:
            self._record(AuditResult(
                run_id=self.run_id, stage_index=stage_index, ok=True, verdict="skipped",
                why="pure action step (no assertion)" if not spec else "auditor disabled", tier=0, frame_paths=fpaths,
            ))
            return
        eff_q = self._effective_jpeg_quality()

        def _ready(fr: ScreenFrame | None) -> ScreenFrame | None:
            if fr is None:
                return None
            r = ensure_jpeg_frame(fr, max_edge=self._max_edge, quality=eff_q)
            return r if _is_valid_image_bytes(getattr(r, "jpeg_bytes", None)) else None

        safe_tl: list[dict[str, Any]] = []
        for e in timeline_frames or ():
            if (rfr := _ready(e.get("frame"))) is None:
                continue
            se: dict[str, Any] = {
                "frame": rfr, "frame_path": e.get("frame_path"),
                "video_time_ms": e.get("video_time_ms"), "action": str(e.get("action") or "").strip(),
            }
            if url := str(e.get("url") or "").strip():
                se["url"] = url
            if e.get("is_peak"):
                se["is_peak"] = True
            for fk in ("peak_score", "offset_ms"):
                if e.get(fk) is not None:
                    with contextlib.suppress(TypeError, ValueError):
                        se[fk] = float(e[fk])
            safe_tl.append(se)
        ready_main = _ready(frame)
        if ready_main is None and not safe_tl:
            self._record(AuditResult(
                run_id=self.run_id, stage_index=stage_index, ok=False, verdict="fail",
                why="missing settled checkpoint frame for audit", tier=1, frame_paths=fpaths,
            ))
            return
        job: dict[str, Any] = {
            "stage_index": stage_index, "action": action, "assert_spec": spec,
            "frame": ready_main or safe_tl[-1]["frame"],
            "context_frames": [r for cf in (context_frames or ())[:3] if (r := _ready(cf)) is not None],
            "frame_paths": fpaths, "extra_facts": dict(extra_facts or {}), "sub_assertions": clean_subs,
            "sub_actions": [str(s).strip() for s in (sub_actions or ()) if str(s).strip()],
            "sub_assertion_anchors": [int(a) for a in (sub_assertion_anchors or ()) if not isinstance(a, bool)],
            "timeline_frames": safe_tl, "native_frame": native_frame, "native_frame_path": native_frame_path,
        }
        self._pending_stages.add(stage_index)
        self._stage_frame_paths[stage_index] = list(fpaths)
        if self.defer_until_drain:
            self._deferred.append(job)
            return
        wait_prior = True if wait_for_prior is None else bool(wait_for_prior)
        job["prior_events"] = [ev for s, ev in self._stage_done.items() if s < stage_index and not ev.is_set()] if wait_prior else []
        job["stage_done_event"] = self._stage_done[stage_index] = asyncio.Event()
        task = asyncio.create_task(self._run_audit(**job))
        self._tasks.append(task)
        self._tasks_by_stage[stage_index] = task

    async def drain(self, *, timeout_s: float | None = None) -> list[AuditResult]:
        eff_timeout = timeout_s
        if self._deadline_monotonic is not None:
            rem_run = _wb.remaining_wall_s(self._deadline_monotonic) or 0.0
            eff_timeout = rem_run if eff_timeout is None else min(max(0.0, float(eff_timeout)), rem_run)
        deadline = (time.monotonic() + max(0.0, float(eff_timeout))) if eff_timeout is not None else None
        timed_out = False
        if self._deferred:
            batch, self._deferred = list(self._deferred), []
            if deadline is None:
                for job in batch:
                    await self._run_audit(**job)
            else:
                self._tasks.extend(asyncio.create_task(self._run_audit(**job)) for job in batch)
        while self._tasks:
            batch, self._tasks = list(self._tasks), []
            rem = None if deadline is None else max(0.0, deadline - time.monotonic())
            done, pending = (set(), batch) if rem == 0.0 else await asyncio.wait(batch, timeout=rem)
            if done:
                await asyncio.gather(*done, return_exceptions=True)
            if pending:
                for t in pending:
                    t.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
                timed_out = True
                break
        self._tasks_by_stage.clear()
        if timed_out:
            for si in sorted(self._pending_stages - self._cancelled_stages):
                if (t1 := self._tier1_cache.pop(si, None)) is not None:
                    self._stage_frame_paths.pop(si, None)
                    self._finalize_audit_result(
                        stage_index=si, tier=1, **t1,
                        extra_meta={"tier2_skipped_reason": "cancelled_by_drain", "budget_exhausted": True},
                    )
                    continue
                started = self._stage_started_perf.get(si)
                elapsed_ms = round((time.perf_counter() - started) * 1000.0, 1) if started is not None else 0.0
                self._record(AuditResult(
                    run_id=self.run_id, stage_index=si, ok=False, verdict="inconclusive",
                    why="audit wall-budget timeout before completion", tier=1, elapsed_ms=elapsed_ms,
                    frame_paths=self._stage_frame_paths.pop(si, []),
                    meta={"audit_timeout": True, "error_code": _wb.BUDGET_EXHAUSTED},
                ))
        return self.completed_results()

    async def aclose(self) -> None:
        await self.drain()
        if self._owns_client:
            await self._client.aclose()

    def _record(self, res: AuditResult) -> None:
        self._pending_stages.discard(res.stage_index)
        self._stage_frame_paths.pop(res.stage_index, None)
        self._tier1_cache.pop(res.stage_index, None)
        if res.stage_index in self._cancelled_stages:
            return
        self._results.append(res)
        if res.ok and res.verdict == "pass":
            for fact in _extract_facts(res.why):
                self._verified_facts[f"S{res.stage_index}_{len(self._verified_facts)}"] = fact
            if res.why:
                self._verified_facts[f"S{res.stage_index}_why"] = res.why[:96]
        if self._on_result is not None:
            with contextlib.suppress(Exception):
                self._on_result(res)

    async def _call_tier(
        self, *, is_tier2: bool, prompt_text: str, frame: ScreenFrame, context_frames: list[ScreenFrame],
        system_prompt: str | None = None, max_tokens: int | None = None, frame_labels: list[str] | None = None,
        enable_tier1_thinking: bool = False, model_override: str | None = None, expected_key_points: int = 0,
        require_key_points: bool = False, max_repair_rounds: int = _sllm.DEFAULT_BATCH_MAX_REPAIR_ROUNDS,
        stage_index: int | None = None, usage_sink: dict[str, Any] | None = None,
        deadline_monotonic: float | None = None,
    ) -> tuple[str, dict[str, Any] | None, str]:
        base_url, api_key, primary_model = self._creds()
        eff_deadline = float(deadline_monotonic) if deadline_monotonic is not None else self._job_deadline()
        en = self._is_english(prompt_text)
        eff_override = (model_override or "").strip()
        if not eff_override:
            from skydive_ext.extensions import get_active_extension

            ap = get_active_extension().auditor_policy
            if ap is not None and ap.resolve_model_override is not None:
                eff_override = str(ap.resolve_model_override(base_url, primary_model, is_tier2) or "").strip()
        target_model = eff_override or (
            self._resolve_tier2_model(base_url, primary_model) if is_tier2 else primary_model
        )
        eff_q, raw_frames = self._effective_jpeg_quality(), [*context_frames, frame]
        raw_labels = frame_labels if (frame_labels and len(frame_labels) == len(raw_frames)) else None
        all_frames, eff_labels = dedup_frames_by_sha1(
            raw_frames, raw_labels, max_edge=self._max_edge, quality=eff_q
        )
        content: list[dict[str, Any]] = [{"type": "text", "text": prompt_text}]
        end_lbl = " (final frame)" if en else "（终态帧）"
        frame_tag = "Frame" if en else "截图"
        for idx, fr in enumerate(all_frames):
            ready_fr = ensure_jpeg_frame(fr, max_edge=self._max_edge, quality=eff_q)
            if _is_valid_image_bytes(getattr(ready_fr, "jpeg_bytes", None)):
                lbl = (
                    eff_labels[idx] if eff_labels and idx < len(eff_labels)
                    else f"F{idx + 1}{end_lbl if idx == len(all_frames) - 1 else ''}"
                )
                url = _frame_to_data_url(ready_fr, max_edge=self._max_edge, quality=eff_q)
                content.extend([{"type": "text", "text": f"[{frame_tag} {lbl}]"}, {"type": "image_url", "image_url": {"url": url}}])
        default_sys = (
            (AUDIT_TIER2_SYSTEM_PROMPT_EN if is_tier2 else AUDIT_TIER1_SYSTEM_PROMPT_EN)
            if en else (AUDIT_TIER2_SYSTEM_PROMPT if is_tier2 else AUDIT_TIER1_SYSTEM_PROMPT)
        )
        sys_prompt = system_prompt or default_sys
        if str(self._run_context.get("platform") or "").strip().lower() == "web":
            sys_prompt = f"{sys_prompt}{WEB_AUDIT_URL_RULE_EN if en else _WEB_AUDIT_URL_RULE}"
        tier_tag = "tier2" if is_tier2 else "tier1"
        pname = f"audit_S{stage_index if stage_index is not None else 0}_{tier_tag}"
        self._record_prompt(f"{pname}_system", sys_prompt, stage_index=stage_index, meta={"tier": 2 if is_tier2 else 1})
        self._record_prompt(f"{pname}_prompt", prompt_text, stage_index=stage_index, meta={"tier": 2 if is_tier2 else 1})
        base_messages: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}, {"role": "user", "content": content}]
        base_out = max_tokens if max_tokens is not None else (1024 if is_tier2 else 512)
        cfg_think = self._thinking_level or _sllm.normalize_thinking_level(os.environ.get("SKYDIVE_THINKING_LEVEL"))
        if cfg_think:
            init_reason = "low" if (not is_tier2 and cfg_think in ("high", "medium")) else cfg_think
            out_tokens, enable_think = _sllm.recommended_max_tokens(base_out, init_reason), init_reason != "none"
        else:
            init_reason, out_tokens, enable_think = ("low" if (is_tier2 or enable_tier1_thinking) else "none"), base_out, is_tier2
        extra_hint = (
            (
                "Ensure `ok` is boolean, `verdict` is pass/fail/inconclusive matching `ok`, and `why` is non-empty"
                + (f", with exactly {expected_key_points} `key_points_checked` items consistent with `ok`." if expected_key_points > 0 else ".")
            ) if en else (
                "请确保 `ok` 为布尔值、`verdict` 为 pass/fail/inconclusive 且与 `ok` 一致、`why` 非空"
                + (f"，`key_points_checked` 严格包含 {expected_key_points} 项且与顶层 `ok` 自洽。" if expected_key_points > 0 else "。")
            )
        )

        async def _invoke(active_model: str, *, retries: int = 0) -> tuple[str, dict[str, Any]]:
            for att in range(retries + 1):
                if _wb.budget_exhausted(eff_deadline):
                    raise _sllm.StructuredLLMError(
                        "Audit LLM wall budget exhausted", error_code=_wb.BUDGET_EXHAUSTED,
                        phase="audit", retryable=False, attempts=att + 1,
                        elapsed_ms=0.0, cause="budget_exhausted",
                        provider=self._provider, model=active_model,
                    )
                try:
                    res = await _sllm.call_structured_json_with_repair(
                        base_messages=base_messages,
                        validator=lambda obj: validate_audit_payload(
                            obj, expected_key_points=expected_key_points, require_key_points=require_key_points, english=en
                        ),
                        base_url=base_url, api_key=api_key, model=active_model, dialect=self._dialect,
                        provider=self._provider, english_feedback=en,
                        slot_id=self._slot_id, initial_reasoning=init_reason, initial_max_tokens=out_tokens,
                        enable_thinking_flag=enable_think, stateful_kv=self._stateful_kv,
                        max_repair_rounds=max_repair_rounds, timeout_s=max(1.0, min(self._timeout_s, _wb.remaining_wall_s(eff_deadline) or 1.0)),
                        client=self._client, error_prefix="Audit", extra_repair_hint=extra_hint,
                        http_transient_retries=0, deadline_monotonic=eff_deadline,
                    )
                    _accumulate_usage(usage_sink, res.usage, res.elapsed_ms, active_model)
                    return res.raw_content, res.value
                except Exception as exc:
                    if att < retries and _is_retryable_audit_exc(exc) and not _wb.budget_exhausted(eff_deadline):
                        if self._transient_retry_delay_s > 0:
                            wait_s = min(self._transient_retry_delay_s * (att + 1), max(0.0, _wb.remaining_wall_s(eff_deadline) or 0.0))
                            await asyncio.sleep(wait_s)
                        continue
                    raise
            raise RuntimeError("Audit retry loop exhausted unexpectedly")

        tried_models: set[str] = set()
        last_err = ""
        if is_tier2 and target_model != primary_model:
            tried_models.add(target_model)
            try:
                return *(await _invoke(target_model)), target_model
            except Exception as exc:
                last_err = str(exc)
            target_model = primary_model
        tried_models.add(target_model)
        try:
            return *(await _invoke(target_model, retries=self._transient_retries)), target_model
        except ValueError as exc:
            return str(exc), None, target_model
        except Exception as exc:
            fb_model = self._resolve_tier2_fallback_model() if is_tier2 else ""
            if fb_model and fb_model not in tried_models:
                try:
                    return *(await _invoke(fb_model)), fb_model
                except ValueError as fb_exc:
                    return str(fb_exc), None, fb_model
                except Exception as fb_exc:
                    detail = f"{fb_exc} (prior error: {str(exc)[:120]}"
                    if last_err:
                        detail += f"; prior tier2 error: {last_err[:120]}"
                    raise RuntimeError(f"{detail})") from fb_exc
            if last_err:
                raise RuntimeError(f"{exc} (prior tier2 error: {last_err[:120]})") from exc
            raise

    @staticmethod
    def _enrich_kps_with_timeline(kps: list[dict[str, Any]], selected_timeline: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not selected_timeline:
            return kps
        n, enriched = len(selected_timeline), []
        for idx, kp in enumerate(kps):
            item = dict(kp)
            raw_list = item.get("frame_indices") if isinstance(item.get("frame_indices"), list) else ()
            fidxs = list(dict.fromkeys(max(1, min(n, fi)) for fi in raw_list if isinstance(fi, int) and not isinstance(fi, bool)))
            raw_fi = item.get("frame_index")
            clamped = (
                max(1, min(n, raw_fi)) if (isinstance(raw_fi, int) and not isinstance(raw_fi, bool))
                else (fidxs[-1] if fidxs else min(n, idx + 1))
            )
            entry = selected_timeline[clamped - 1]
            item["frame_index"] = clamped
            if fidxs:
                item["frame_indices"] = fidxs
            for k in ("frame_path", "video_time_ms"):
                if entry.get(k) is not None and entry.get(k) != "":
                    item[k] = entry[k]
            enriched.append(item)
        return enriched

    def _finalize_audit_result(
        self, *, stage_index: int, parsed: dict[str, Any] | None, raw_fallback: str, tier: int,
        used_model: str, t0: float, frame_paths: list[str], settled_frame: ScreenFrame,
        kps: list[dict[str, Any]] | None = None, multi_assert: bool = False,
        roi_crops: list[dict[str, Any]] | None = None, fallback_ledger_extracts: Any | None = None,
        usage: dict[str, Any] | None = None,
        observed_frames: Sequence[tuple[int, str, ScreenFrame | None]] = (),
        extra_meta: dict[str, Any] | None = None,
    ) -> AuditResult:
        elapsed = round((time.perf_counter() - t0) * 1000.0, 1)
        meta: dict[str, Any] = {"facts": [], "audit_model": used_model}
        if multi_assert:
            meta["multi_assert"] = True
        if usage:
            meta["usage"] = dict(usage)
        if extra_meta:
            meta.update(extra_meta)
        if parsed is None:
            ok_out, verdict, why, out_kps = False, "fail", f"audit validation failed: {raw_fallback[:160]}", []
        else:
            ok_out, verdict, why = bool(parsed["ok"]), parsed["verdict"], parsed["why"]
            out_kps = list(kps if kps is not None else (parsed["key_points_checked"] or ()))
            meta["facts"] = _extract_facts(why)
            if parsed.get("observed"):
                meta["observed"] = parsed["observed"]
            if ok_out and parsed.get("needs_review"):
                meta["needs_review"] = True
                if parsed.get("review_reason"):
                    meta["review_reason"] = parsed["review_reason"]
        verified = bool(ok_out and verdict == "pass")
        raw_ext = (parsed or {}).get("ledger_extracts") or fallback_ledger_extracts
        if raw_ext:
            usable_frames: list[tuple[int, str, ScreenFrame | None]] = []
            for idx, fp, fr in observed_frames:
                path = str(fp or "").strip()
                if path and (fr is None or not _is_blank_observed_frame(fr)):
                    usable_frames.append((int(idx), path, fr))
            fallback_fp = frame_paths[-1] if frame_paths else (settled_frame.saved_path or f"frames/ckpt_S{stage_index:02d}.jpg")
            default_fp, default_fr = _pick_ledger_frame_path(usable_frames, out_kps, None, fallback_fp)
            if not default_fp:
                default_fp = fallback_fp
            if default_fr is None:
                default_fr = settled_frame
            for it in _csl.parse_ledger_extracts(raw_ext):
                raw_fi = it.get("frame_index")
                fi = raw_fi if isinstance(raw_fi, int) and not isinstance(raw_fi, bool) else None
                fp, fr = (
                    _pick_ledger_frame_path(usable_frames, out_kps, fi, default_fp) if fi is not None else (default_fp, default_fr)
                )
                if not fp:
                    fp = default_fp
                if fr is None:
                    fr = default_fr
                fact_verified = _fact_verified_by_key_points(it, out_kps, stage_verified=verified)
                self.ledger.record(
                    it["key"], it["value"], stage_index=stage_index, frame_path=fp,
                    source="model_visual", frame=fr, verified=fact_verified,
                )
        if verified:
            self.ledger.mark_stage_verification(stage_index, True)
        stage_ledger = [e.to_dict() for e in self.ledger.entries_for_stage(stage_index)]
        res = AuditResult(
            run_id=self.run_id, stage_index=stage_index, ok=ok_out, verdict=verdict, why=why, tier=tier,
            key_points_checked=out_kps, elapsed_ms=elapsed, frame_paths=frame_paths,
            roi_crops=list(roi_crops or ()), cross_stage_ledger=stage_ledger, meta=meta,
        )
        self._record(res)
        return res

    async def _run_audit(
        self, *, stage_index: int, action: str, assert_spec: str, frame: ScreenFrame,
        context_frames: list[ScreenFrame], frame_paths: list[str], extra_facts: dict[str, str],
        sub_assertions: list[str] | None = None, sub_actions: list[str] | None = None,
        sub_assertion_anchors: list[int] | None = None, timeline_frames: list[dict[str, Any]] | None = None,
        native_frame: ScreenFrame | None = None, native_frame_path: str | None = None,
        prior_events: list[asyncio.Event] | None = None, stage_done_event: asyncio.Event | None = None,
    ) -> AuditResult:
        t0 = time.perf_counter()
        self._stage_started_perf[stage_index] = t0
        try:
            prior_wait_timed_out, prior_wait_ms = False, 0.0
            if prior_events:
                pw_t0, pw_deadline = time.perf_counter(), self._job_deadline()
                for ev in prior_events:
                    if ev.is_set():
                        continue
                    if (rem_wait := max(0.0, pw_deadline - time.monotonic())) <= 0.0:
                        prior_wait_timed_out = True
                        break
                    try:
                        await asyncio.wait_for(ev.wait(), timeout=rem_wait)
                    except TimeoutError:
                        prior_wait_timed_out = True
                        break
                prior_wait_ms = round((time.perf_counter() - pw_t0) * 1000.0, 1)
                if prior_wait_timed_out:
                    _log.warning(
                        "Stage S%d prior audit wait timed out after %.1fms (cap=%.1fs); proceeding with available facts",
                        stage_index, prior_wait_ms, self._timeout_s,
                    )
            async with self._semaphore:
                job_deadline = self._job_deadline()
                clean_subs = [str(s).strip() for s in (sub_assertions or ()) if str(s).strip()]
                is_multi, tl = len(clean_subs) >= 2, list(timeline_frames or ())
                if is_multi and not tl:
                    tl = [{"frame": frame, "frame_path": frame_paths[-1] if frame_paths else None, "video_time_ms": None}]
                en = self._is_english(f"{action} {assert_spec}")
                facts = {**self._verified_facts, **extra_facts}
                facts_block = (
                    (f"\n{'Prior recorded facts (for cross-step matching):' if en else '前序已记录事实（供跨步数值/单号对照）：'}\n" + "\n".join(f"- {k}: {v}" for k, v in list(facts.items())[-12:]))
                    if facts else ""
                )
                ledger_block, ref_frames, ref_labels = _csl.prepare_ledger_prompt_and_refs(self.ledger, stage_index, english=en)
                global_prefix = f"{ctx}\n" if (ctx := self._build_global_context_block(stage_index)) else ""
                sub_acts = [s.strip() for s in (sub_actions or ()) if s.strip()]
                max_tl = 16 if (is_multi or any(_is_explicit_peak_entry(e) for e in tl)) else 12
                selected_tl = _sample_timeline_frames(tl, max_frames=max_tl) if (is_multi or len(tl) >= 2) else []
                if selected_tl:
                    stage_ctx, eff_last = [e["frame"] for e in selected_tl[:-1]], selected_tl[-1]["frame"]
                    stage_labels: list[str] | None = self._format_frame_label_items(selected_tl)
                    eff_paths = list(dict.fromkeys(e["frame_path"] for e in selected_tl if e.get("frame_path"))) or (
                        [] if is_multi else list(frame_paths)
                    )
                else:
                    stage_ctx, eff_last, stage_labels, eff_paths = context_frames, frame, None, list(frame_paths)
                self._stage_frame_paths[stage_index] = list(eff_paths)
                eff_ctx = [*ref_frames, *stage_ctx]
                if ref_labels:
                    end_tag = " (final frame)" if en else "（终态帧）"
                    s_lbls = stage_labels or [f"F{i + 1}{end_tag if i == len(stage_ctx) else ''}" for i in range(len(stage_ctx) + 1)]
                    call_labels: list[str] | None = [*ref_labels, *s_lbls]
                else:
                    call_labels = stage_labels
                raw_payload = [*eff_ctx, eff_last]
                raw_labels = call_labels if (call_labels and len(call_labels) == len(raw_payload)) else None
                dedup_payload, dedup_labels = dedup_frames_by_sha1(
                    raw_payload, raw_labels, max_edge=self._max_edge, quality=self._effective_jpeg_quality()
                )
                if dedup_payload:
                    eff_ctx, eff_last = dedup_payload[:-1], dedup_payload[-1]
                    if dedup_labels is not None:
                        call_labels = dedup_labels
                if selected_tl:
                    observed_frames = [
                        (i, str(e.get("frame_path") or "").strip(), e.get("frame"))
                        for i, e in enumerate(selected_tl, start=1)
                        if str(e.get("frame_path") or "").strip()
                    ]
                else:
                    fp0 = str(eff_paths[-1]).strip() if eff_paths else str(getattr(eff_last, "saved_path", "") or "").strip()
                    observed_frames = [(1, fp0, eff_last)] if fp0 else []
                n_ref_kept = sum(1 for f in eff_ctx if any(f is r for r in ref_frames))

                def _anchor_tag(anc: int) -> str:
                    if anc <= 0:
                        return ""
                    sa = f" ({sub_acts[anc - 1][:24]})" if (en and 1 <= anc <= len(sub_acts)) else (f"（{sub_acts[anc - 1][:24]}）" if 1 <= anc <= len(sub_acts) else "")
                    return f" [after sub-step {anc}{sa}]" if en else f" [对应子步 {anc}{sa}]"

                anchors_valid = (
                    sub_assertion_anchors if (is_multi and sub_assertion_anchors and len(sub_assertion_anchors) == len(clean_subs)) else []
                )
                sub_acts_block = (
                    (f"{'Sub-action order:' if en else '本阶段子步骤顺序：'}\n" + "\n".join(f"{i + 1}. {sa}" for i, sa in enumerate(sub_acts)) + "\n")
                    if (sub_acts if is_multi else len(sub_acts) >= 2) else ""
                )
                if is_multi:
                    ref_note = (
                        (f" (first {n_ref_kept} `[Frame REF_S...]` are prior ledger refs; stage frames stay `F1..F{len(selected_tl)}`)" if en else f"（前 {n_ref_kept} 张 `[截图 REF_S...]` 为前序阶段账本参考帧，本阶段帧号仍以 `F1..F{len(selected_tl)}` 为准）")
                        if n_ref_kept else ""
                    )
                    assert_lines = "\n".join(
                        f"A{i + 1}{_anchor_tag(anchors_valid[i] if i < len(anchors_valid) else 0)}: {a}"
                        for i, a in enumerate(clean_subs)
                    )
                    base_prompt = (
                        f"{global_prefix}Stage S{stage_index}\nSummary: {action}\n{sub_acts_block}"
                        f"Keyframes ({len(selected_tl)} chronological frames{ref_note}): "
                        f"{', '.join(stage_labels or ())}\nAssertions ({len(clean_subs)} items):\n{assert_lines}{facts_block}{ledger_block}"
                        if en else
                        f"{global_prefix}长任务阶段 S{stage_index}\n阶段概要：{action}\n{sub_acts_block}"
                        f"关键帧序列（按时间顺序共 {len(selected_tl)} 张，每张图上方均已标明 `[截图 Fi(...)]`{ref_note}）："
                        f"{', '.join(stage_labels or ())}\n待核验断言清单（共 {len(clean_subs)} 条）：\n{assert_lines}{facts_block}{ledger_block}"
                    )
                    sys_p: str | None = AUDIT_MULTI_ASSERT_SYSTEM_PROMPT_EN if en else AUDIT_MULTI_ASSERT_SYSTEM_PROMPT
                    exp_kps, req_kps, t1_think = len(clean_subs), True, True
                    t1_tok: int | None = min(6144, max(4096, 1536 + 260 * len(clean_subs)))
                    t2_tok: int | None = min(8192, max(6144, 2048 + 320 * len(clean_subs)))
                else:
                    frames_line = (
                        (f"Keyframes ({len(selected_tl)} chronological frames; last is settled final frame): {', '.join(stage_labels or ())}" if en else f"关键帧序列（按时间顺序共 {len(selected_tl)} 张，最后一张为本步稳定后终态帧）：{', '.join(stage_labels or ())}")
                        if selected_tl else (f"{len(eff_ctx) + 1} screenshot(s) attached; last is settled final frame." if en else f"共附 {len(eff_ctx) + 1} 张截图，最后一张为本步稳定后终态帧。")
                    )
                    sa_sec = f"\n{sub_acts_block.rstrip()}" if sub_acts_block else ""
                    anc0 = sub_assertion_anchors[0] if sub_assertion_anchors else 0
                    base_prompt = (
                        f"{global_prefix}Stage S{stage_index}\nAction: {action}{sa_sec}\nAssertion{_anchor_tag(anc0)}: {assert_spec}{facts_block}{ledger_block}\n{frames_line}"
                        if en else
                        f"{global_prefix}步骤 S{stage_index}\n操作动作：{action}{sa_sec}\n断言要求{_anchor_tag(anc0)}：{assert_spec}{facts_block}{ledger_block}\n{frames_line}"
                    )
                    sys_p, exp_kps, req_kps, t1_tok, t2_tok, t1_think = None, 0, False, None, None, (len(eff_ctx) + 1) >= 4
                dims = (native_frame.width, native_frame.height) if native_frame is not None else None
                prompt_text = f"{base_prompt}{_roi.build_roi_prompt_hint(native_frame_path, dims, english=en)}"
                has_native = native_frame is not None and bool(native_frame_path)

                def _kps_for(p: dict[str, Any] | None) -> list[dict[str, Any]] | None:
                    return (self._enrich_kps_with_timeline(p["key_points_checked"], selected_tl) if p else []) if is_multi else None

                async def _call_tier_for_roi(**kw: Any) -> tuple[str, dict[str, Any] | None, str]:
                    return await self._call_tier(stage_index=stage_index, usage_sink=usage_sink, deadline_monotonic=job_deadline, **kw)

                async def _roi_followup(p_obj: dict[str, Any] | None) -> tuple[dict[str, Any] | None, str | None, list[dict[str, Any]]]:
                    return await _roi.maybe_run_roi_followup(
                        parsed=p_obj, stage_index=stage_index, native_frame=native_frame, native_frame_path=native_frame_path,
                        base_prompt=base_prompt, main_frame=eff_last, context_frames=eff_ctx, frame_labels=call_labels,
                        call_tier_fn=_call_tier_for_roi, system_prompt=sys_p, max_tokens=t2_tok,
                        expected_key_points=exp_kps, require_key_points=req_kps, reporter=self._reporter, run_dir=self._run_dir,
                        english=en,
                    )

                usage_sink: dict[str, Any] = {}
                tier = 1
                try:
                    raw1, parsed1, model1 = await self._call_tier(
                        is_tier2=False, prompt_text=prompt_text, frame=eff_last, context_frames=eff_ctx,
                        system_prompt=sys_p, max_tokens=t1_tok, frame_labels=call_labels,
                        enable_tier1_thinking=t1_think, expected_key_points=exp_kps, require_key_points=req_kps,
                        stage_index=stage_index, usage_sink=usage_sink, deadline_monotonic=job_deadline,
                    )
                    kps1 = _kps_for(parsed1)
                    if parsed1 is not None:
                        self._tier1_cache[stage_index] = {
                            "parsed": parsed1, "raw_fallback": raw1, "used_model": model1, "t0": t0,
                            "frame_paths": list(eff_paths), "settled_frame": eff_last, "kps": kps1,
                            "multi_assert": is_multi, "roi_crops": [],
                            "fallback_ledger_extracts": parsed1.get("ledger_extracts"),
                            "usage": dict(usage_sink), "observed_frames": observed_frames,
                        }
                    twarn = _has_temporal_regression(kps1 or [], anchors_valid) if (is_multi and parsed1) else None
                    wants_roi1 = bool(parsed1 and parsed1.get("roi_requests") and has_native)
                    chosen, used_model, raw_fb, roi_crops = parsed1, model1, raw1, []
                    extra_meta: dict[str, Any] = (
                        {"prior_audit_wait_timed_out": True, "prior_audit_wait_ms": prior_wait_ms}
                        if prior_wait_timed_out else {}
                    )
                    clean_pass = bool(parsed1 and parsed1["ok"] and (not is_multi or parsed1["verdict"] == "pass") and not twarn and not wants_roi1)
                    if not clean_pass and ((wants_t2_roi := wants_roi1 and not twarn) or (twarn or self._has_distinct_tier2_model())):
                        can_t2, rem_t2 = self._can_start_tier2(job_deadline)
                        if not can_t2:
                            extra_meta.update({"tier2_skipped_reason": "insufficient_budget", "tier2_remaining_s": round(rem_t2, 2)})
                            if _wb.budget_exhausted(job_deadline):
                                extra_meta["budget_exhausted"] = True
                            _log.warning(
                                "Stage S%d skipping Tier-2 audit escalation: remaining=%.1fs < min=%.1fs",
                                stage_index, rem_t2, self._min_tier2_budget_s,
                            )
                        else:
                            tier = 2
                            try:
                                if wants_t2_roi:
                                    fp, fm, roi_crops = await _roi_followup(parsed1)
                                    chosen, used_model = fp or parsed1, fm or model1
                                else:
                                    extra_t2 = (
                                        (f"\n[Review] Possible temporal regression ({twarn}); verify frames captured AFTER the action, not earlier frames." if en else f"\n【复核提示】初审疑似存在时序帧号倒退（{twarn}），请严格核对对应操作完成之后的真实画面帧，严禁引用操作前旧帧。")
                                        if twarn else (
                                            ("\n[Review] Initial pass found failed item(s); re-check each frame carefully to confirm." if en else "\n【复核提示】初审判定存在未通过项，请二次逐帧仔细核验并确认最终结论，避免误判或漏检。")
                                            if (is_multi and parsed1 and not parsed1["ok"]) else ""
                                        )
                                    )
                                    raw2, parsed2, model2 = await self._call_tier(
                                        is_tier2=True, prompt_text=prompt_text + extra_t2, frame=eff_last, context_frames=eff_ctx,
                                        system_prompt=sys_p, max_tokens=t2_tok, frame_labels=call_labels,
                                        expected_key_points=exp_kps, require_key_points=req_kps,
                                        stage_index=stage_index, usage_sink=usage_sink, deadline_monotonic=job_deadline,
                                    )
                                    chosen, used_model, raw_fb = parsed2 or parsed1, (model2 if parsed2 is not None else model1), raw2 or raw1
                                    if chosen is not None and chosen.get("roi_requests") and has_native:
                                        can_roi, rem_roi = self._can_start_tier2(job_deadline)
                                        if can_roi:
                                            fp, fm, roi_crops = await _roi_followup(chosen)
                                            if fp is not None:
                                                chosen, used_model = fp, fm or used_model
                                        else:
                                            extra_meta.update({"roi_followup_skipped_reason": "insufficient_budget", "roi_followup_remaining_s": round(rem_roi, 2)})
                            except Exception as t2_exc:
                                if parsed1 is None:
                                    raise
                                t2_cleaned = " ".join(_cr.redact_text_secrets(str(t2_exc)).split())
                                t2_code = str(getattr(t2_exc, "error_code", "") or "")
                                t2_budget = t2_code == _wb.BUDGET_EXHAUSTED or _wb.budget_exhausted(job_deadline)
                                tier, chosen, used_model, raw_fb, roi_crops = 1, parsed1, model1, raw1, []
                                extra_meta.update({"tier2_skipped_reason": "budget_exhausted" if t2_budget else "tier2_error", "tier2_error": t2_cleaned[:200]})
                                if t2_budget:
                                    extra_meta["budget_exhausted"] = True
                                if t2_code:
                                    extra_meta["tier2_error_code"] = t2_code
                                _log.warning(
                                    "Stage S%d Tier-2 audit failed (%s); preserving completed Tier-1 result",
                                    stage_index, extra_meta["tier2_skipped_reason"],
                                )
                    return self._finalize_audit_result(
                        stage_index=stage_index, parsed=chosen, raw_fallback=raw_fb, tier=tier, used_model=used_model,
                        t0=t0, frame_paths=eff_paths, settled_frame=eff_last,
                        kps=_kps_for(chosen) if chosen is not None else kps1, multi_assert=is_multi,
                        roi_crops=roi_crops, fallback_ledger_extracts=(parsed1 or {}).get("ledger_extracts"),
                        usage=usage_sink or None, observed_frames=observed_frames, extra_meta=extra_meta or None,
                    )
                except Exception as exc:
                    cleaned = " ".join(_cr.redact_text_secrets(str(exc)).split())
                    err_code = str(getattr(exc, "error_code", "") or "")
                    budget_stop = err_code == _wb.BUDGET_EXHAUSTED or _wb.budget_exhausted(job_deadline)
                    meta_err: dict[str, Any] = {
                        "facts": [], **({"multi_assert": True} if is_multi else {}),
                        **({"usage": dict(usage_sink)} if usage_sink else {}),
                        **({"error_code": _wb.BUDGET_EXHAUSTED if budget_stop else err_code} if (budget_stop or err_code) else {}),
                        **({"audit_timeout": True} if budget_stop else {}),
                        **({"prior_audit_wait_timed_out": True, "prior_audit_wait_ms": prior_wait_ms} if prior_wait_timed_out else {}),
                    }
                    why = (
                        f"audit budget exhausted (BUDGET_EXHAUSTED): {cleaned[:200].rstrip()}"
                        if budget_stop else
                        f"audit error: {cleaned[:239].rstrip() + '…' if len(cleaned) > 240 else cleaned}"
                    )
                    res = AuditResult(
                        run_id=self.run_id, stage_index=stage_index, ok=False,
                        verdict="inconclusive" if budget_stop else "fail",
                        why=why, tier=tier, elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 1),
                        frame_paths=eff_paths, meta=meta_err,
                    )
                    self._record(res)
                    return res
        finally:
            if stage_done_event is not None:
                stage_done_event.set()


__all__ = [
    "AUDIT_MULTI_ASSERT_SYSTEM_PROMPT", "AUDIT_TIER1_SYSTEM_PROMPT", "AUDIT_TIER2_SYSTEM_PROMPT",
    "DEFAULT_AUDIT_TIMEOUT_S", "DEFAULT_MIN_TIER2_BUDGET_S",
    "DEFAULT_TIER2_FALLBACK_MODEL", "DEFAULT_TIER2_STRONG_MODEL", "SidecarAuditor",
    "_frame_gray_thumb", "_frame_to_data_url", "_has_temporal_regression", "_is_retryable_audit_exc",
    "_parse_audit_json", "_sample_timeline_frames", "_thumb_diff_metrics",
    "dedup_frames_by_sha1", "frame_content_sha1", "validate_audit_payload",
]
