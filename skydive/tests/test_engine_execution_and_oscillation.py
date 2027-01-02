"""Focused tests for V12A engine physics, idempotent setup, oscillation, concurrency, and truth fixes."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from PIL import Image
from skydive_agent.types import ActionCommand, ScreenFrame

from skydive_ext.devices.protocol import ControlResult, DeviceCapabilities, DeviceFrame
from skydive_ext.engine._runtime_alerts import VISUAL_OSCILLATION_ALERT, VisualOscillationDetector
from skydive_ext.engine._session_ops import build_and_write_run_summary
from skydive_ext.engine._url_tools import normalize_url_for_compare
from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.engine.replan_policy import evaluate_prior_audit_early_stop, record_step_metadata
from skydive_ext.engine.session_helpers import SessionConfig
from skydive_ext.engine.session_runner import SessionCoordinator
from skydive_ext.engine.sidecar_auditor import SidecarAuditor
from skydive_ext.engine.splitter import SplitPlan, SplitStep
from skydive_ext.engine.temporal_audit import begin_startup_capture
from skydive_ext.engine.token_tracker import TokenUsageAccumulator
from skydive_ext.report.schema import AuditResult, StageOutcome
from skydive_ext.tools.protocol import ToolResult


def _jpeg_frame(color: tuple[int, int, int], *, seq: int = 1) -> DeviceFrame:
    buf = io.BytesIO()
    Image.new("RGB", (64, 36), color).save(buf, format="JPEG", quality=92)
    return DeviceFrame(buf.getvalue(), 64, 36, seq=seq, ts=time.time(), mime_type="image/jpeg")


@dataclass
class _Spec:
    name: str
    read_only: bool = False
    idempotent: bool = True
    is_write_action: bool = False
    timeout_ms: int | None = 5000
    params: dict[str, Any] = field(default_factory=dict)


class _NavTk:
    app_id = "web-stub"

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def list_tools(self) -> list[Any]:
        return [_Spec("open_url"), _Spec("navigate")]

    async def call(self, tool_name: str, args: dict[str, Any], _device: Any = None) -> ToolResult:
        self.calls.append((tool_name, dict(args)))
        return ToolResult(ok=True, summary=f"nav:{args.get('url', '')}", data={"url": args.get("url", "")})

    def prompt_instructions(self) -> str:
        return ""

    async def close(self) -> None:
        return None


class _Dev:
    platform, serial, control_connected = "web", "stub-1", True
    capabilities = DeviceCapabilities(platform="web")

    def __init__(self, *, current_url: str = "", rec_err: str = "") -> None:
        self.current_url, self._rec_err, self.drags, self.swipes, self.events = current_url, rec_err, [], [], []

    def get_latest_frame(self) -> None:
        return None

    async def drag(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
        self.drags.append((nx1, ny1, nx2, ny2, duration_ms))
        return ControlResult(True)

    async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 220) -> ControlResult:
        self.swipes.append((nx1, ny1, nx2, ny2, duration_ms))
        return ControlResult(True)

    async def start_recording(self, _out_mp4: str) -> bool:
        self.events.append("start_recording")
        if self._rec_err:
            raise RuntimeError(self._rec_err)
        return True

    async def stop_recording(self) -> None:
        return None


def _mk_coord(tmp_path: Path, dev: _Dev, *, tk: _NavTk | None = None, **cfg_kw: Any) -> SessionCoordinator:
    plan = SplitPlan(steps=[SplitStep(index=1, action="inspect")])
    coord = SessionCoordinator(
        device=dev, toolkit=tk, plan=plan,  # type: ignore[arg-type]
        cfg=SessionConfig(case_name="v12a", runs_dir=str(tmp_path), enable_audit=False, stream_digest=False, base_url="http://127.0.0.1:9/v1", api_key="k", model="m", **cfg_kw),
    )
    coord.plan, coord.base_url, coord.api_key, coord.model = plan, "http://127.0.0.1:9/v1", "k", "m"
    coord._init_components()
    return coord


def test_drag_uses_pointer_drag_and_tight_tap_spacing() -> None:
    dev = _Dev()
    ex = CompositeMobileExecutor(dev, coord_space="normalized", settle_after_action=False)  # type: ignore[arg-type]
    assert ex.inter_tap_spacing_s == 0.04
    cmd = ActionCommand(verb="drag", args={"x1": 100, "y1": 200, "x2": 600, "y2": 200, "duration_ms": 350}, raw="drag 100 200 600 200")
    assert asyncio.run(ex.execute(cmd, frame=None)).ok is True
    assert dev.drags == [(0.1, 0.2, 0.6, 0.2, 350)] and dev.swipes == []


def test_replan_policy_does_not_treat_non_entry_first_stage_as_entry() -> None:
    s1 = SplitStep(index=1, action="Check card", assert_spec="card visible")
    s2 = SplitStep(index=2, action="Check panel", assert_spec="panel visible")
    out1 = StageOutcome(run_id="r1", stage_index=1, goal=s1.action, status="fail", steps=2, audit=AuditResult(run_id="r1", stage_index=1, ok=False, verdict="fail", why="mismatch"))
    assert evaluate_prior_audit_early_stop([out1], superseded_stage_indices=set(), step_meta_by_index={1: record_step_metadata(s1), 2: record_step_metadata(s2)}, entry_retry_used=False) is None
    entry = SplitStep(index=1, action="Open target", tool_call={"tool": "open_url", "args": {"url": "https://example.org"}})
    out_e = StageOutcome(run_id="r1", stage_index=1, goal=entry.action, status="fail", steps=1, audit=AuditResult(run_id="r1", stage_index=1, ok=False, verdict="fail", why="unreachable"))
    dec_e = evaluate_prior_audit_early_stop([out_e], superseded_stage_indices=set(), step_meta_by_index={1: record_step_metadata(entry)}, entry_retry_used=False)
    assert dec_e is not None and dec_e.action == "retry_entry"


def test_idempotent_same_url_setup_tool_skip(tmp_path: Path) -> None:
    assert normalize_url_for_compare("HTTPS://Example.COM:443/app/?a=1#h") == "https://example.com/app?a=1#h"
    assert normalize_url_for_compare("http://example.com:80/app/") == "http://example.com/app"
    assert normalize_url_for_compare("about:blank") == ""
    tk = _NavTk()
    coord = _mk_coord(tmp_path, _Dev(current_url="https://example.com/orders/?tab=all#top"), tk=tk)
    err = asyncio.run(coord._run_setup_tools([
        {"tool": "open_url", "args": {"url": "HTTPS://example.com:443/orders?tab=all#top"}},
        {"tool": "open_url", "args": {"url": "https://example.com/orders?tab=all#top", "reload": True}},
        {"tool": "navigate", "args": {"url": "https://example.com/settings"}},
    ]))
    assert err is None and len(tk.calls) == 2 and tk.calls[0][1].get("reload") is True
    assert tk.calls[1][1]["url"] == "https://example.com/settings" and coord.executed_setup_tools[0]["skipped_already_at_url"] is True


def test_visual_oscillation_detector_alternation_and_monotonic() -> None:
    det = VisualOscillationDetector()
    a, b = _jpeg_frame((20, 20, 20), seq=1), _jpeg_frame((230, 230, 230), seq=2)
    assert det.observe(a) is None and det.observe(b) is None and det.observe(a) is None
    assert det.observe(b) == VISUAL_OSCILLATION_ALERT
    assert det.observe(a) is None and det.observe(b) is None
    det.reset()
    for i, c in enumerate(((10, 10, 10), (80, 80, 80), (160, 160, 160), (240, 240, 240)), start=1):
        assert det.observe(_jpeg_frame(c, seq=i)) is None


def test_sidecar_auditor_concurrent_without_stateful_serialization(tmp_path: Path) -> None:
    active, peak, lock, both_entered = 0, 0, threading.Lock(), threading.Event()

    class _H(BaseHTTPRequestHandler):
        def log_message(self, *_a: object) -> None:
            return None

        def do_POST(self) -> None:
            nonlocal active, peak
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            with lock:
                active += 1
                peak = max(peak, active)
                both_entered.set() if active >= 2 else None
            both_entered.wait(timeout=1.5)
            body = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "ok"}'}}]}).encode()
            with lock:
                active -= 1
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    coord = _mk_coord(tmp_path, _Dev(), stateful_kv=True, audit_concurrency=4)
    assert coord.active_auditor is not None and coord.active_auditor.defer_until_drain is False
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def _run() -> list[AuditResult]:
        aud = SidecarAuditor(base_url=f"http://127.0.0.1:{srv.server_port}/v1", api_key="k", model="m", stateful_kv=True, transient_retries=0)
        sf = ScreenFrame(_jpeg_frame((100, 120, 140)).jpeg_bytes, 64, 36, seq=1, ts=time.time(), mime_type="image/jpeg")
        aud.enqueue(stage_index=1, action="a1", assert_spec="ok1", frame=sf, wait_for_prior=False)
        aud.enqueue(stage_index=2, action="a2", assert_spec="ok2", frame=sf, wait_for_prior=False)
        res = await aud.drain(timeout_s=5.0)
        await aud.aclose()
        return res

    try:
        results = asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()
    assert len(results) == 2 and all(r.ok for r in results) and peak >= 2


def test_recording_error_timing_and_unverified_summary(tmp_path: Path, monkeypatch: Any) -> None:
    monkeypatch.setenv("PATH", "")
    dev = _Dev(rec_err="encoder_missing")
    cap = asyncio.run(begin_startup_capture(dev, out_mp4=str(tmp_path / "rec.mp4")))  # type: ignore[arg-type]
    asyncio.run(cap.stop())
    assert cap.recording_path is None and cap.recording_error and "encoder_missing" in cap.recording_error
    dev.events.clear()
    split_ts: list[int] = []

    async def _slow_split(_goal: str, **_kw: Any) -> SplitPlan:
        await asyncio.sleep(0.03)
        split_ts.append(int(time.time() * 1000))
        dev.events.append("splitter_done")
        return SplitPlan(steps=[SplitStep(index=1, action="inspect")])

    coord = SessionCoordinator(
        device=dev, raw_goal="inspect", split_fn=_slow_split,  # type: ignore[arg-type]
        cfg=SessionConfig(case_name="t", runs_dir=str(tmp_path), save_video=True, enable_audit=False, stream_digest=False, base_url="http://127.0.0.1:9/v1", api_key="k", model="m"),
    )
    coord.started_at_ms = int(time.time() * 1000)
    asyncio.run(coord._start_capture_and_resolve_plan())
    assert split_ts and coord.started_at_ms <= split_ts[0] and dev.events == ["splitter_done", "start_recording"]
    assert coord.recording_error and "encoder_missing" in coord.recording_error
    coord.setup_band_end_ms = 123.4
    coord.foreground_tracker.observe("com.example.a")
    coord.foreground_tracker.observe("com.example.b")
    coord.stage_outcomes = [StageOutcome(run_id=coord.run_id, stage_index=1, goal="inspect", status="pass", steps=1, error="SCREEN_CAPTURE_EMPTY", exec_observation="blank frame")]
    summary = asyncio.run(build_and_write_run_summary(coord, token_tracker=TokenUsageAccumulator(), write_tools=[]))
    assert summary.outcome == "fail" and summary.meta["recording_error"] == coord.recording_error
    assert summary.meta["setup_band_end_ms"] == 123.4 and summary.meta["app_transitions"] == ["com.example.a", "com.example.b"]
    assert summary.meta["audit_total"] == 0 and summary.meta["verified_stage_count"] == 0 and summary.meta["unverified_stage_notes"] == ["S1: blank frame"]
