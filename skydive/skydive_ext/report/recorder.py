"""Structured NDJSON event recorder, frame archiver, post-login timer, and canonical `run-card.json` emitter."""

from __future__ import annotations

import contextlib
import io
import json
import re
import sys
import threading
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from PIL import Image

from skydive_ext.engine.credentials import mask_secrets, redact_value
from skydive_ext.report.digest import format_event_line, write_agent_manifest, write_run_digest
from skydive_ext.report.html_report import write_html_report
from skydive_ext.report.run_loader import RUN_CARD_FILENAME, atomic_write_text, write_run_card
from skydive_ext.report.schema import (
    AuditResult,
    CheckpointEvent,
    ReportEvent,
    RunSummary,
    StageOutcome,
)
from skydive_ext.report.verdict import (
    FAILURE_KINDS,
    is_inconclusive_verdict,
    resolve_verification_state,
)

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_CARD_EMIT_EVENTS = frozenset({"run_plan", "stage_outcome", "audit_result", "run_summary"})
_INTERRUPT_WRITE_VERBS = frozenset({
    "click", "tap", "double_click", "right_click", "long_press",
    "type", "clear_text", "press", "swipe", "drag",
})


def _summary_is_interrupted(path: Path) -> bool:
    with contextlib.suppress(Exception):
        data = json.loads(path.read_text(encoding="utf-8"))
        return isinstance(data, dict) and isinstance(data.get("meta"), dict) and data["meta"].get("interrupted") is True
    return False


def _encode_jpeg(image: bytes | bytearray | memoryview, *, rgb_size: tuple[int, int] | None = None, quality: int = 80) -> bytes:
    raw = bytes(image)
    if not raw and rgb_size is None:
        raise ValueError("Cannot encode empty image bytes without rgb_size")
    if rgb_size is not None:
        w, h = rgb_size
        if w <= 0 or h <= 0 or len(raw) != w * h * 3:
            raise ValueError(f"Invalid rgb_size {rgb_size} for {len(raw)} bytes")
        img = Image.frombytes("RGB", (w, h), raw)
    elif raw[:2] == b"\xff\xd8":
        return raw
    else:
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


class EventReporter:
    """Writes redacted JSONL telemetry, prompts, JPEG frames, summary, `run-card.json`, and HTML report."""

    def __init__(
        self, run_id: str, output_dir: str | Path, secrets: Sequence[str] = (),
        stream_to_stderr: bool = False, stream_prefix: str = "",
    ) -> None:
        self.run_id, self.output_dir = run_id, Path(output_dir)
        self.frames_dir = self.output_dir / "frames"
        self.events_path, self.digest_path = self.output_dir / "events.jsonl", self.output_dir / "digest.txt"
        self.prompts_path, self.summary_path = self.output_dir / "prompts.json", self.output_dir / "summary.json"
        self.report_path, self.run_card_path = self.output_dir / "report.html", self.output_dir / RUN_CARD_FILENAME
        self.frames_dir.mkdir(parents=True, exist_ok=True)
        self._secrets, self._stream_to_stderr, self._stream_prefix = [s for s in secrets if s], bool(stream_to_stderr), stream_prefix
        self._lock, self._prompts = threading.Lock(), []
        self._process_start_mono, self._process_start_ms = time.monotonic(), int(time.time() * 1000)
        self._exec_start_mono: float | None = None
        self._exec_start_ms: int | None = None
        self._exec_start_reason: str | None = None

    def add_secrets(self, secrets: Sequence[str]) -> None:
        with self._lock:
            self._secrets.extend(s for s in secrets if s and s not in self._secrets)

    def redact(self, text: str) -> str:
        with self._lock:
            return mask_secrets(text, tuple(self._secrets))

    @property
    def exec_timer_started(self) -> bool:
        return self._exec_start_mono is not None

    def setup_sec(self) -> float:
        return round(max(0.0, (self._exec_start_mono or time.monotonic()) - self._process_start_mono), 3)

    def exec_wall_ms(self) -> float:
        return round(max(0.0, (time.monotonic() - (self._exec_start_mono or self._process_start_mono)) * 1000.0), 2)

    def exec_wall_sec(self) -> float:
        return round(self.exec_wall_ms() / 1000.0, 3)

    def total_wall_sec(self) -> float:
        return round(max(0.0, time.monotonic() - self._process_start_mono), 3)

    def mark_exec_timer_start(self, reason: str = "post_login") -> float:
        now_m, now_ms = time.monotonic(), int(time.time() * 1000)
        with self._lock:
            self._exec_start_mono, self._exec_start_ms, self._exec_start_reason = now_m, now_ms, reason
            setup_s = round(max(0.0, now_m - self._process_start_mono), 3)
        self.emit_checkpoint(CheckpointEvent(
            run_id=self.run_id, stage_index=-1, label="exec_timer_start", ts_ms=now_ms,
            data={"reason": reason, "setup_sec": setup_s, "exec_start_ms": now_ms},
        ))
        return setup_s

    def save_frame(self, image: bytes | bytearray | memoryview, name: str, *, rgb_size: tuple[int, int] | None = None, quality: int = 80) -> str:
        jpeg = _encode_jpeg(image, rgb_size=rgb_size, quality=quality)
        safe = _SAFE_NAME_RE.sub("_", Path(name).name).strip("._") or "frame.jpg"
        safe = safe if safe.lower().endswith((".jpg", ".jpeg")) else f"{safe}.jpg"
        with self._lock:
            (self.frames_dir / safe).write_bytes(jpeg)
        return f"frames/{safe}"

    def save_tick_frame(self, tick_index: int, image: bytes | bytearray | memoryview, *, rgb_size: tuple[int, int] | None = None, quality: int = 80) -> str:
        return self.save_frame(image, f"tick_{tick_index:03d}.jpg", rgb_size=rgb_size, quality=quality)

    def save_checkpoint_frame(self, stage_index: int, image: bytes | bytearray | memoryview, *, rgb_size: tuple[int, int] | None = None, suffix: str = "", quality: int = 82) -> str:
        sfx = _SAFE_NAME_RE.sub("_", suffix).strip("_") if suffix else ""
        return self.save_frame(image, f"ckpt_S{stage_index:02d}_{sfx}.jpg" if sfx else f"ckpt_S{stage_index:02d}.jpg", rgb_size=rgb_size, quality=quality)

    def _redact_model(self, event: ReportEvent) -> ReportEvent:
        with self._lock:
            sec = tuple(self._secrets)
        return type(event).model_validate(redact_value(event.model_dump(mode="json"), sec))

    def emit_event(self, event: ReportEvent) -> ReportEvent:
        clean = self._redact_model(event)
        with self._lock:
            sec, stream_err, prefix = tuple(self._secrets), self._stream_to_stderr, self._stream_prefix
            digest_line = format_event_line(clean, secrets=sec)
            for path, line in ((self.events_path, clean.model_dump_json()), (self.digest_path, digest_line)):
                with path.open("a", encoding="utf-8") as fp:
                    fp.write(line + "\n")
                    fp.flush()
        if clean.event_type in _CARD_EMIT_EVENTS:
            with contextlib.suppress(Exception):
                write_run_card(self.output_dir)
        if stream_err:
            print(f"[{mask_secrets(prefix, sec)}] {digest_line}" if prefix else digest_line, file=sys.stderr, flush=True)
        return clean

    emit_plan = emit_tick = emit_tool = emit_checkpoint = emit_audit = emit_stage_outcome = emit_event

    def emit_ephemeral_event(self, payload: dict[str, Any]) -> None:
        """Append a live-only telemetry record to `events.jsonl` without altering digest or run-card."""
        with self._lock:
            sec = tuple(self._secrets)
            line = json.dumps(redact_value(payload, sec), ensure_ascii=False, separators=(",", ":"))
            with self.events_path.open("a", encoding="utf-8") as fp:
                fp.write(line + "\n")
                fp.flush()

    def record_prompt(self, name: str, content: str, *, stage_index: int | None = None, meta: dict[str, Any] | None = None) -> None:
        with self._lock:
            sec = tuple(self._secrets)
            self._prompts.append({
                "name": mask_secrets(name, sec), "content": mask_secrets(content, sec), "ts_ms": int(time.time() * 1000),
                **({"stage_index": stage_index} if stage_index is not None else {}),
                **({"meta": redact_value(meta, sec)} if meta else {}),
            })
            self.prompts_path.write_text(json.dumps(self._prompts, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def write_prompts(self, prompts: dict[str, Any] | list[dict[str, Any]]) -> Path:
        with self._lock:
            cleaned = redact_value(prompts, tuple(self._secrets))
            if isinstance(cleaned, list):
                self._prompts = cleaned
            self.prompts_path.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return self.prompts_path

    def write_final(self, summary: RunSummary) -> Path:
        meta = dict(summary.meta or {})
        total_wall = self.total_wall_sec()
        meta.setdefault("total_wall_sec", total_wall)
        meta.setdefault("run_started_at_ms", self._process_start_ms)
        if self._exec_start_mono is not None:
            meta.setdefault("setup_sec", self.setup_sec())
            meta.setdefault("exec_wall_sec", self.exec_wall_sec())
            meta.setdefault("exec_timer_reason", self._exec_start_reason or "post_login")
            meta.setdefault("exec_start_ms", self._exec_start_ms)
        clean_summary = self._redact_model(summary.model_copy(update={
            "meta": meta, "report_path": summary.report_path or "report.html",
            "total_wall_sec": summary.total_wall_sec if summary.total_wall_sec is not None else total_wall,
            "wall_ms": summary.wall_ms if summary.wall_ms > 0 or self._exec_start_mono is None else self.exec_wall_ms(),
            "started_at_ms": summary.started_at_ms or self._process_start_ms,
            "finished_at_ms": summary.finished_at_ms or int(time.time() * 1000),
        }))
        assert isinstance(clean_summary, RunSummary)
        with self._lock:
            if _summary_is_interrupted(self.summary_path):
                return self.report_path
            sec = tuple(self._secrets)
            atomic_write_text(self.summary_path, clean_summary.model_dump_json(indent=2) + "\n")
            if self._prompts and not self.prompts_path.exists():
                self.prompts_path.write_text(json.dumps(self._prompts, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        html_path = write_html_report(self.output_dir)
        write_run_digest(self.output_dir, secrets=sec)
        write_agent_manifest(self.output_dir, secrets=sec)
        write_run_card(self.output_dir)
        self.emit_event(clean_summary)
        return html_path

    def write_interrupted(
        self,
        *,
        case_name: str = "interrupted",
        platform: str = "desktop",
        serial: str = "",
        reason: str = "parent_stdin_eof",
        recording_path: str | None = None,
        web_forensics: dict[str, Any] | None = None,
        error_code: str | None = None,
        retryable: bool | None = None,
        phase: str | None = None,
        elapsed_ms: float | None = None,
        failure_kind: str = "interrupted",
        token_usage: dict[str, Any] | None = None,
        has_write_action: bool | None = None,
        attempted_write_tools: Sequence[str] | None = None,
        report_path: str | None = None,
        stages: Sequence[StageOutcome] | None = None,
        extra_meta: dict[str, Any] | None = None,
    ) -> Path:
        """Fast synchronous flush invoked by the stdin-EOF watchdog within 5 seconds."""
        plat = platform if platform in ("android", "ios", "harmony", "macos", "desktop", "web") else "desktop"
        now_ms = int(time.time() * 1000)
        stages_by_idx: dict[int, StageOutcome] = {}
        audits_by_idx: dict[int, AuditResult] = {}
        total_stages = total_steps = 0
        prompt_tokens = completion_tokens = total_tokens = 0
        event_has_write, derived_write_tools = False, []
        with self._lock:
            if self.events_path.is_file():
                for line in self.events_path.read_text(encoding="utf-8", errors="replace").splitlines():
                    if not line.strip():
                        continue
                    try:
                        raw = json.loads(line)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(raw, dict):
                        continue
                    et = raw.get("event_type")
                    if et == "run_plan" and isinstance(raw.get("stages"), list):
                        total_stages = max(total_stages, len(raw["stages"]))
                        em = raw.get("meta") if isinstance(raw.get("meta"), dict) else {}
                        if raw.get("has_write_action") is True or em.get("has_write_action") is True:
                            event_has_write = True
                    elif et == "tick":
                        verb = str(raw.get("action_verb") or "").strip().lower()
                        if verb != "reflect":
                            total_steps += 1
                        if verb in _INTERRUPT_WRITE_VERBS and verb not in derived_write_tools:
                            derived_write_tools.append(verb)
                        tu = raw.get("token_usage") or raw.get("usage")
                        if isinstance(tu, dict):
                            with contextlib.suppress(TypeError, ValueError):
                                prompt_tokens += int(tu.get("prompt_tokens") or tu.get("input_tokens") or 0)
                                completion_tokens += int(tu.get("completion_tokens") or tu.get("output_tokens") or 0)
                                total_tokens += int(tu.get("total_tokens") or 0)
                    elif et == "stage_outcome":
                        with contextlib.suppress(Exception):
                            st = StageOutcome.model_validate(raw)
                            stages_by_idx[st.stage_index] = st
                    elif et in ("audit_result", "audit"):
                        with contextlib.suppress(Exception):
                            ar = AuditResult.model_validate(raw)
                            audits_by_idx[ar.stage_index] = ar
            for st in stages or ():
                model = StageOutcome.model_validate(st) if isinstance(st, dict) else st
                stages_by_idx[model.stage_index] = model
            for si, ar in audits_by_idx.items():
                if (st := stages_by_idx.get(si)) is None:
                    continue
                ns = st.status
                if ns == "pass" and ar.verdict != "skipped" and not ar.ok:
                    ns = "inconclusive" if is_inconclusive_verdict(ar.verdict) else "fail"
                stages_by_idx[si] = st.model_copy(update={"audit": ar, "status": ns})
            write_tools: list[str] = []
            for name in attempted_write_tools or ():
                clean = str(name).strip()
                if clean and clean not in write_tools:
                    write_tools.append(clean)
            eff_write = bool(
                has_write_action is True or event_has_write or bool(write_tools)
                or (has_write_action is None and bool(derived_write_tools))
            )
            if eff_write:
                for verb in derived_write_tools:
                    if verb not in write_tools:
                        write_tools.append(verb)
            stages = [stages_by_idx[k] for k in sorted(stages_by_idx)]
            for i, st in enumerate(stages):
                has_audit = st.audit is not None and str(st.audit.verdict or "").strip().lower() not in ("", "skipped")
                if st.verification_state is None and (st.status != "skipped" or has_audit):
                    vs = resolve_verification_state(
                        st.audit.verdict if st.audit is not None else None,
                        audit_ok=st.audit.ok if st.audit is not None else None, has_audit=st.audit is not None,
                    )
                    stages[i] = st.model_copy(update={"verification_state": vs})
            total_stages = max(total_stages, len(stages))
            passed_stages = sum(1 for st in stages if st.status == "pass")
            failed_stages = sum(1 for st in stages if st.status == "fail")
            impossible_stages = sum(1 for st in stages if st.status in ("impossible", "inconclusive"))
            total_wall = self.total_wall_sec()
            fk = failure_kind if failure_kind in FAILURE_KINDS else "interrupted"
            meta: dict[str, Any] = {
                **(extra_meta or {}),
                "interrupted": True, "fatal_error": reason, "status": "interrupted",
                "failure_kind": fk, "total_wall_sec": total_wall, "run_started_at_ms": self._process_start_ms,
            }
            if error_code:
                meta["error_code"] = error_code
            if retryable is not None:
                meta["retryable"] = bool(retryable)
            if phase:
                meta["phase"] = phase
            if elapsed_ms is not None:
                meta["error_elapsed_ms"] = round(float(elapsed_ms), 1)
            if token_usage:
                meta["token_usage"] = dict(token_usage)
            if total_tokens or prompt_tokens or completion_tokens:
                merged_tu = dict(meta.get("token_usage") or {})
                tick_pt = prompt_tokens
                tick_ct = completion_tokens
                tick_tot = total_tokens or (prompt_tokens + completion_tokens)
                prev_pt = int(merged_tu.get("prompt_tokens") or merged_tu.get("input_tokens") or 0)
                prev_ct = int(merged_tu.get("completion_tokens") or merged_tu.get("output_tokens") or 0)
                prev_tot = int(merged_tu.get("total_tokens") or 0)
                merged_tu["prompt_tokens"] = max(prev_pt, tick_pt)
                merged_tu["completion_tokens"] = max(prev_ct, tick_ct)
                merged_tu["total_tokens"] = max(prev_tot, tick_tot, merged_tu["prompt_tokens"] + merged_tu["completion_tokens"])
                meta["token_usage"] = merged_tu
            if web_forensics:
                meta["web_forensics"] = web_forensics
            if write_tools:
                meta["attempted_write_tools"] = write_tools
            if eff_write:
                meta["has_write_action"] = True
            summary = RunSummary(
                run_id=self.run_id,
                case_name=case_name,
                platform=plat,  # type: ignore[arg-type]
                serial=serial,
                ok=False,
                passed=False,
                outcome="fail",
                passed_stages=passed_stages,
                failed_stages=failed_stages,
                impossible_stages=impossible_stages,
                inconclusive_count=impossible_stages,
                total_stages=total_stages,
                total_steps=total_steps,
                wall_ms=self.exec_wall_ms(),
                total_wall_sec=total_wall,
                failure_kind=fk,  # type: ignore[arg-type]
                attempted_write_tools=write_tools,
                recording_path=recording_path,
                report_path=report_path or "report.html",
                stages=stages,
                started_at_ms=self._process_start_ms,
                finished_at_ms=now_ms,
                has_write_action=eff_write,
                meta=meta,
            )
            sec = tuple(self._secrets)
            atomic_write_text(self.summary_path, summary.model_dump_json(indent=2) + "\n")
            with contextlib.suppress(Exception), self.events_path.open("a", encoding="utf-8") as fp:
                fp.write(summary.model_dump_json() + "\n")
                fp.flush()
        with contextlib.suppress(Exception):
            write_run_digest(self.output_dir, secrets=sec)
        with contextlib.suppress(Exception):
            write_html_report(self.output_dir)
        with contextlib.suppress(Exception):
            write_run_card(self.output_dir, status_override="interrupted")
        return self.summary_path
