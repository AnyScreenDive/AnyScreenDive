"""Async three-state SidecarAuditor (`pass` / `fail` / `inconclusive`) with ROI review & ledger."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import time
from pathlib import Path
from typing import Any

import httpx
from skydive_agent.types import ScreenFrame

from skydive_ext.devices.settle import frame_gray_thumb as _frame_gray_thumb
from skydive_ext.devices.settle import thumb_diff_metrics as _thumb_diff_metrics
from skydive_ext.report.schema import AuditResult, AuditVerdict

from . import credentials as _cr
from . import structured_llm as _sllm
from .cross_stage_ledger import CrossStageLedger
from .roi_review import parse_roi_requests, run_roi_followup_audit
from .temporal_audit import sample_timeline_frames as _sample_timeline_frames

AUDIT_SYSTEM_PROMPT = (
    "You are an independent visual verification auditor.\n"
    "Judge the stage strictly from the attached screenshot(s) and cross-stage ledger.\n"
    "Return strict JSON:\n"
    '{"verdict": "pass" | "fail" | "inconclusive", "ok": boolean, "why": string, '
    '"key_points_checked": [{"point": string, "ok": boolean, "verdict": "pass"|"fail"|"inconclusive", "evidence": string}], '
    '"roi_requests": [{"boxNorm": [x1,y1,x2,y2], "purpose": string}], '
    '"ledger_extracts": [{"key": string, "value": string}]}\n'
    'Never mark "pass" when evidence is missing, obscured, or contradictory; use "inconclusive" when unverifiable.'
)


def _frame_to_data_url(frame: ScreenFrame) -> str:
    return f"data:{frame.mime_type};base64,{base64.b64encode(frame.jpeg_bytes).decode('ascii')}"


def _parse_audit_json(raw: str) -> dict[str, Any] | None:
    try:
        obj = _sllm.extract_json_object(raw)
    except ValueError:
        return None
    return validate_audit_payload(obj)


def validate_audit_payload(obj: dict[str, Any]) -> dict[str, Any]:
    raw_v = str(obj.get("verdict") or "").strip().lower()
    if raw_v in ("impossible", "inconclusive"):
        verdict: AuditVerdict = "inconclusive"
    elif raw_v == "pass":
        verdict = "pass"
    elif raw_v == "fail":
        verdict = "fail"
    else:
        verdict = "pass" if obj.get("ok") is True else "fail"
    # Invariant: only "pass" may have ok=True; "inconclusive" and "fail" always yield ok=False.
    ok = verdict == "pass" and obj.get("ok") is not False
    if not ok and verdict == "pass":
        verdict = "fail"
    kps_raw = obj.get("key_points_checked") if isinstance(obj.get("key_points_checked"), list) else []
    kps: list[dict[str, Any]] = []
    for kp in kps_raw:
        if not isinstance(kp, dict):
            continue
        kv = str(kp.get("verdict") or ("pass" if kp.get("ok") is True else "fail")).strip().lower()
        if kv in ("impossible", "inconclusive"):
            kv = "inconclusive"
        elif kv != "pass":
            kv = "fail"
        kps.append({
            "point": str(kp.get("point") or ""),
            "ok": kv == "pass",
            "verdict": kv,
            "evidence": str(kp.get("evidence") or ""),
        })
    return {
        "verdict": verdict,
        "ok": ok,
        "why": str(obj.get("why") or "").strip(),
        "key_points_checked": kps,
        "roi_requests": parse_roi_requests(obj.get("roi_requests")),
        "ledger_extracts": obj.get("ledger_extracts") if isinstance(obj.get("ledger_extracts"), list) else [],
    }


def _has_temporal_regression(kps: list[dict[str, Any]], anchors_valid: bool) -> str | None:
    if not anchors_valid or not kps:
        return None
    prev_idx = -1
    for kp in kps:
        fi = kp.get("frame_index")
        if isinstance(fi, int) and not isinstance(fi, bool):
            if fi < prev_idx:
                return f"frame_index regressed {prev_idx}->{fi}"
            prev_idx = fi
    return None


def _is_retryable_audit_exc(exc: BaseException) -> bool:
    return _sllm.is_transient_httpx_exc(exc)


class SidecarAuditor:
    """Bounded async visual auditor producing three-state `pass`/`fail`/`inconclusive` verdicts."""

    def __init__(
        self,
        *,
        run_id: str,
        base_url: str | None = None,
        api_key: str | None = None,
        model: str | None = None,
        tier2_base_url: str | None = None,
        tier2_api_key: str | None = None,
        tier2_model: str | None = None,
        dialect: str = "deepseek",
        stateful_kv: bool = False,
        max_concurrency: int = 4,
        run_dir: Path | None = None,
        ledger: CrossStageLedger | None = None,
        timeout_s: float = 45.0,
    ) -> None:
        self.run_id = run_id
        self.dialect = dialect
        self.stateful_kv = bool(stateful_kv)
        self._base_url, self._api_key, self._model = _cr.resolve_llm_credentials(
            api_key=api_key, base_url=base_url, model=model, dialect=dialect, require_key=False
        )
        self._t2_base = (tier2_base_url or self._base_url).rstrip("/")
        self._t2_key = tier2_api_key if tier2_api_key is not None else self._api_key
        self._t2_model = tier2_model or self._model
        self._run_dir = Path(run_dir) if run_dir is not None else None
        self.ledger = ledger or CrossStageLedger(run_dir=self._run_dir)
        self._sem = asyncio.Semaphore(max(1, int(max_concurrency)))
        self._tasks: list[asyncio.Task[AuditResult]] = []
        self._results: list[AuditResult] = []
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s, connect=10.0),
            trust_env=False,
            proxy=_cr.resolve_http_proxy(self._base_url),
        )

    def _has_distinct_tier2_model(self) -> bool:
        return (self._t2_model, self._t2_base) != (self._model, self._base_url)

    def _build_content(
        self,
        prompt_text: str,
        frame: ScreenFrame,
        context_frames: list[ScreenFrame],
        frame_labels: list[str] | None,
    ) -> list[dict[str, Any]]:
        parts: list[dict[str, Any]] = [{"type": "text", "text": prompt_text}]
        all_frames = [*context_frames, frame]
        for idx, fr in enumerate(all_frames):
            if not getattr(fr, "jpeg_bytes", None):
                continue
            lbl = frame_labels[idx] if (frame_labels and idx < len(frame_labels)) else f"F{idx + 1}"
            parts.append({"type": "text", "text": f"[{lbl}]"})
            parts.append({"type": "image_url", "image_url": {"url": _frame_to_data_url(fr)}})
        return parts

    async def _call_tier(
        self,
        *,
        is_tier2: bool,
        prompt_text: str,
        frame: ScreenFrame,
        context_frames: list[ScreenFrame],
        system_prompt: str,
        max_tokens: int = 2048,
        frame_labels: list[str] | None = None,
    ) -> tuple[str, dict[str, Any] | None, str]:
        base = self._t2_base if is_tier2 else self._base_url
        key = self._t2_key if is_tier2 else self._api_key
        model = self._t2_model if is_tier2 else self._model
        endpoint = f"{base.rstrip('/')}/chat/completions"
        msgs = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": self._build_content(prompt_text, frame, context_frames, frame_labels)},
        ]
        fields = _sllm.build_reasoning_payload_fields(
            base_url=base,
            model=model,
            dialect=self.dialect,
            initial_reasoning="low" if is_tier2 else "none",
            initial_max_tokens=max_tokens,
            stateful_kv=self.stateful_kv,
        )
        raw, _, _, _ = await _sllm.post_chat_completion_with_retry(
            self._client,
            endpoint,
            headers_fn=lambda: _cr.build_llm_headers(base, key, model=model),
            payload_fn=lambda: {
                "model": model,
                "messages": msgs,
                "stream": False,
                "temperature": 0.0,
                "response_format": {"type": "json_object"},
                **fields,
            },
            error_prefix="Audit",
        )
        return raw, _parse_audit_json(raw), model

    def submit(self, **kwargs: Any) -> asyncio.Task[AuditResult]:
        task = asyncio.create_task(self.audit_stage(**kwargs), name=f"skydive-audit-s{kwargs.get('stage_index', 0)}")
        self._tasks.append(task)
        return task

    async def drain(self) -> list[AuditResult]:
        pending = list(self._tasks)
        self._tasks.clear()
        if pending:
            done = await asyncio.gather(*pending, return_exceptions=True)
            for item in done:
                if isinstance(item, AuditResult) and item not in self._results:
                    self._results.append(item)
        return list(self._results)

    async def audit_stage(
        self,
        *,
        stage_index: int,
        assert_spec: str,
        settled_frame: ScreenFrame | None,
        context_frames: list[ScreenFrame] | None = None,
        frame_paths: list[str] | None = None,
        frame_labels: list[str] | None = None,
        depends_on_prior_stage: bool = False,
        stage_done_event: asyncio.Event | None = None,
    ) -> AuditResult:
        t0 = time.perf_counter()
        eff_paths = list(frame_paths or ())
        try:
            if not assert_spec.strip():
                res = AuditResult(run_id=self.run_id, stage_index=stage_index, ok=True, verdict="skipped", why="no assertion")
                self._results.append(res)
                return res
            if settled_frame is None or not settled_frame.jpeg_bytes:
                res = AuditResult(
                    run_id=self.run_id,
                    stage_index=stage_index,
                    ok=False,
                    verdict="inconclusive",
                    why="no screenshot available for audit",
                    frame_paths=eff_paths,
                )
                self._results.append(res)
                return res
            async with self._sem:
                ledger_block = self.ledger.format_prompt_block(before_stage=stage_index) if depends_on_prior_stage else ""
                prompt = f"Stage {stage_index} assertion:\n{assert_spec.strip()}"
                if ledger_block:
                    prompt += f"\n\n{ledger_block}"
                ctx = list(context_frames or ())
                _, parsed1, _ = await self._call_tier(
                    is_tier2=False,
                    prompt_text=prompt,
                    frame=settled_frame,
                    context_frames=ctx,
                    system_prompt=AUDIT_SYSTEM_PROMPT,
                    frame_labels=frame_labels,
                )
                chosen = parsed1
                tier = 1
                roi_crops: list[dict[str, Any]] = []
                if chosen is not None and chosen.get("roi_requests") and self._run_dir is not None:
                    tier = 2
                    fp, _, roi_crops = await run_roi_followup_audit(
                        stage_index=stage_index,
                        roi_requests=chosen["roi_requests"],
                        base_prompt=prompt,
                        main_frame=settled_frame,
                        context_frames=ctx,
                        frame_labels=frame_labels or [],
                        call_tier_fn=self._call_tier,
                        system_prompt=AUDIT_SYSTEM_PROMPT,
                        max_tokens=2048,
                        run_dir=self._run_dir,
                    )
                    if fp is not None:
                        chosen = fp
                elif chosen is not None and not chosen["ok"] and self._has_distinct_tier2_model():
                    tier = 2
                    _, parsed2, _ = await self._call_tier(
                        is_tier2=True,
                        prompt_text=prompt + "\nRe-verify carefully from the attached evidence.",
                        frame=settled_frame,
                        context_frames=ctx,
                        system_prompt=AUDIT_SYSTEM_PROMPT,
                        frame_labels=frame_labels,
                    )
                    chosen = parsed2 or chosen

                if chosen is None:
                    res = AuditResult(
                        run_id=self.run_id,
                        stage_index=stage_index,
                        ok=False,
                        verdict="inconclusive",
                        why="audit response could not be parsed as JSON",
                        tier=tier,
                        elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 1),
                        frame_paths=eff_paths,
                    )
                else:
                    extracts = chosen.get("ledger_extracts") or []
                    recorded = self.ledger.record_model_extracts(
                        extracts,
                        stage_index=stage_index,
                        frame_path=eff_paths[-1] if eff_paths else "",
                        frame=settled_frame,
                    )
                    verdict: AuditVerdict = chosen["verdict"]
                    res = AuditResult(
                        run_id=self.run_id,
                        stage_index=stage_index,
                        ok=(verdict == "pass"),
                        verdict=verdict,
                        why=str(chosen.get("why") or ""),
                        tier=tier,
                        key_points_checked=list(chosen.get("key_points_checked") or ()),
                        elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 1),
                        frame_paths=eff_paths,
                        roi_crops=roi_crops,
                        cross_stage_ledger=[e.to_dict() for e in recorded],
                    )
                self._results.append(res)
                return res
        except Exception as exc:
            cleaned = " ".join(_cr.mask_secrets(str(exc)).split())[:240]
            res = AuditResult(
                run_id=self.run_id,
                stage_index=stage_index,
                ok=False,
                verdict="fail",
                why=f"audit error: {cleaned}",
                elapsed_ms=round((time.perf_counter() - t0) * 1000.0, 1),
                frame_paths=eff_paths,
            )
            self._results.append(res)
            return res
        finally:
            if stage_done_event is not None:
                stage_done_event.set()

    async def aclose(self) -> None:
        with contextlib.suppress(Exception):
            await self.drain()
        await self._client.aclose()


__all__ = [
    "AUDIT_SYSTEM_PROMPT",
    "SidecarAuditor",
    "_frame_gray_thumb",
    "_frame_to_data_url",
    "_has_temporal_regression",
    "_is_retryable_audit_exc",
    "_parse_audit_json",
    "_sample_timeline_frames",
    "_thumb_diff_metrics",
    "validate_audit_payload",
]
