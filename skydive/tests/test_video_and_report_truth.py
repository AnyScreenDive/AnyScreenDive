"""Real ffmpeg SIGKILL crash-safety and report state-truth contract tests."""

from __future__ import annotations

import io
import json
import os
import shutil
import signal
import struct
import subprocess
import time
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from skydive_ext.devices.protocol import DeviceFrame
from skydive_ext.devices.video_recorder import (
    DEFAULT_FRAG_MOVFLAGS,
    MjpegPipeVideoRecorder,
    StreamVideoRecorder,
    build_compact_video_args,
    mp4_has_moov_in_head,
)
from skydive_ext.report.media import _parse_mp4_mvhd_duration_ms, probe_video_duration_ms
from skydive_ext.report.pi_review import append_segment_run, apply_pi_review
from skydive_ext.report.run_loader import build_canonical_run_card
from skydive_ext.report.schema import AuditResult, RunSummary, StageOutcome


def _write_json(path: Path, payload: dict[str, Any] | RunSummary) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    text = payload.model_dump_json() if isinstance(payload, RunSummary) else json.dumps(payload)
    (path / "summary.json").write_text(text, encoding="utf-8")
    return path


def _synthetic_rgb(idx: int, w: int = 160, h: int = 120) -> bytes:
    buf, off = bytearray(w * h * 3), (idx * 7) % (w - 16)
    for y in range(h):
        row = (y * w + off) * 3
        buf[row : row + 48] = bytes([(idx * 17) % 255, (y * 3) % 255, 210]) * 16
    return bytes(buf)


def _synthetic_jpeg(idx: int, w: int = 160, h: int = 120) -> bytes:
    bio = io.BytesIO()
    Image.frombytes("RGB", (w, h), _synthetic_rgb(idx, w, h)).save(bio, format="JPEG", quality=80)
    return bio.getvalue()


def test_build_compact_video_args_fragmented_vs_faststart() -> None:
    frag = build_compact_video_args()
    assert DEFAULT_FRAG_MOVFLAGS in frag and "+faststart" not in frag and "-g" in frag
    assert "-tune" in frag and frag[frag.index("-tune") + 1] == "zerolatency"
    mono = build_compact_video_args(fragmented=False)
    assert "+faststart" in mono and DEFAULT_FRAG_MOVFLAGS not in mono and "-tune" not in mono


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe required")
@pytest.mark.parametrize("kind", ["stream_rgb", "mjpeg_pipe"])
def test_fragmented_mp4_survives_mid_recording_sigkill(tmp_path: Path, kind: str) -> None:
    counter = [0]

    def _get() -> DeviceFrame:
        counter[0] += 1
        i = counter[0]
        return DeviceFrame(b"", 160, 120, seq=i, rgb=_synthetic_rgb(i)) if kind == "stream_rgb" else DeviceFrame(_synthetic_jpeg(i), 160, 120, seq=i)

    out_mp4 = tmp_path / f"{kind}_killed.mp4"
    rec = (StreamVideoRecorder if kind == "stream_rgb" else MjpegPipeVideoRecorder)(_get, str(out_mp4), fps=10)
    assert rec.start() is True
    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline and not (rec._proc is not None and rec.frames_written >= 16 and out_mp4.is_file() and out_mp4.stat().st_size > 1500):
        time.sleep(0.05)
    proc = rec._proc
    assert proc is not None and proc.poll() is None and out_mp4.is_file() and out_mp4.stat().st_size > 1500
    os.kill(proc.pid, signal.SIGKILL)
    proc.wait(timeout=5.0)
    rec.stop(timeout_s=2.0)
    dur_ms = probe_video_duration_ms(out_mp4)
    assert dur_ms is not None and dur_ms > 0
    assert str(-signal.SIGKILL) in rec.last_error or "code -" in rec.last_error


def test_mp4_has_moov_in_head_box_walker_edges(tmp_path: Path) -> None:
    def _box(btype: bytes, body: bytes) -> bytes:
        return struct.pack(">I4s", 8 + len(body), btype) + body

    ftyp = _box(b"ftyp", b"isom\x00\x00\x02\x00")
    ext_free = struct.pack(">I4sQ", 1, b"free", 24) + b"\x00" * 8
    moov = _box(b"moov", b"\x00" * 16)
    for name, data, expected in (
        ("ext_moov.mp4", ftyp + ext_free + moov, True),
        ("bad_size.mp4", ftyp + struct.pack(">I4s", 4, b"moov") + b"\x00" * 32, False),
        ("short_ext.mp4", ftyp + struct.pack(">I4sQ", 1, b"free", 8) + moov, False),
        ("eof_moov.mp4", ftyp + struct.pack(">I4s", 0, b"moov") + b"\x00" * 16, True),
        ("trunc_moov.mp4", ftyp + struct.pack(">I4s", 1024, b"moov") + b"\x00" * 8, False),
    ):
        p = tmp_path / name
        p.write_bytes(data)
        assert mp4_has_moov_in_head(p) is expected, name
    assert mp4_has_moov_in_head(tmp_path / "missing.mp4") is False


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe required")
def test_clean_stop_skips_redundant_remux_and_remuxes_tail_moov(tmp_path: Path) -> None:
    counter = [0]

    def _get() -> DeviceFrame:
        counter[0] += 1
        return DeviceFrame(b"", 160, 120, seq=counter[0], rgb=_synthetic_rgb(counter[0]))

    valid_dir = _write_json(tmp_path / "valid", {
        "run_id": "r_valid", "case_name": "c", "platform": "desktop", "ok": True, "outcome": "pass",
        "passed_stages": 1, "total_stages": 1, "recording_path": "recording.mp4",
        "stages": [{"stage_index": 1, "status": "pass", "audit": {"verdict": "pass", "ok": True}}],
    })
    mp4 = valid_dir / "recording.mp4"
    rec = StreamVideoRecorder(_get, str(mp4), fps=10)
    remux_calls: list[Path] = []
    orig_remux = rec._remux_faststart
    rec._remux_faststart = lambda out: (remux_calls.append(out), orig_remux(out))[1]  # type: ignore[method-assign]
    assert rec.start() is True
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and rec.frames_written < 8:
        time.sleep(0.05)
    t0 = time.perf_counter()
    assert rec.stop(timeout_s=4.5) == str(mp4) and rec.last_error == ""
    stop_ms = (time.perf_counter() - t0) * 1000.0
    assert mp4_has_moov_in_head(mp4) is True and rec.remux_skipped is True and remux_calls == []
    assert stop_ms < 2500.0
    dur_ms = probe_video_duration_ms(mp4)
    assert dur_ms is not None and dur_ms > 0
    card_ok = build_canonical_run_card(valid_dir)
    assert card_ok.hasVideo is True and card_ok.has_video is True and card_ok.videoURLString == "recording.mp4" and card_ok.recording_path == "recording.mp4"

    tail_mp4 = tmp_path / "tail_moov.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x480:r=10", "-vf", "noise=alls=40:allf=t", "-frames:v", "10", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p", str(tail_mp4)],
        check=True,
    )
    assert tail_mp4.stat().st_size > 65_536 and mp4_has_moov_in_head(tail_mp4) is False
    orig_remux(tail_mp4)
    assert mp4_has_moov_in_head(tail_mp4) is True
    mvhd_ms = _parse_mp4_mvhd_duration_ms(tail_mp4)
    assert mvhd_ms is not None and mvhd_ms > 0

    corrupt_dir = _write_json(tmp_path / "corrupt", {
        "run_id": "r_corrupt", "case_name": "c", "platform": "desktop", "ok": False, "outcome": "fail",
        "failed_stages": 1, "total_stages": 1, "recording_path": "recording.mp4",
        "stages": [{"stage_index": 1, "status": "fail"}],
    })
    (corrupt_dir / "recording.mp4").write_bytes(b"\x00\x00\x00\x18ftypisom" + b"\x00" * 512)
    card_bad = build_canonical_run_card(corrupt_dir)
    assert card_bad.hasVideo is False and card_bad.has_video is False and card_bad.videoURLString is None and card_bad.recording_path is None


def test_timeout_vs_manual_takeover_labels_and_failure_kind(tmp_path: Path) -> None:
    d_llm = _write_json(tmp_path / "llm_to", {
        "run_id": "r_llm", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail", "failure_kind": "timeout",
        "meta": {"interrupted": True, "failure_kind": "timeout", "fatal_error": "LLM_TIMEOUT after 25s"},
        "stages": [{"stage_index": 1, "status": "timeout", "error": "LLM_TIMEOUT"}],
    })
    c_llm = build_canonical_run_card(d_llm)
    assert c_llm.status == "failed" and c_llm.statusLabel == "执行超时" and c_llm.failureKind == "timeout"
    assert build_canonical_run_card(d_llm, status_override="interrupted").statusLabel == "执行超时"
    d_budget = _write_json(tmp_path / "budget", {
        "run_id": "r_bud", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
        "failure_kind": "wall_budget_exceeded",
        "meta": {"interrupted": True, "interrupt_reason": "BUDGET_EXHAUSTED"},
        "stages": [{"stage_index": 1, "status": "error", "error": "wall_budget_exceeded"}],
    })
    c_bud = build_canonical_run_card(d_budget)
    assert c_bud.status == "failed" and c_bud.statusLabel == "执行超时" and c_bud.failureKind == "wall_budget_exceeded"
    d_manual = _write_json(tmp_path / "manual", {
        "run_id": "r_man", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail", "failure_kind": "interrupted",
        "meta": {"interrupted": True, "manual_takeover": True, "interrupt_source": "user"},
        "stages": [{"stage_index": 1, "status": "interrupted"}],
    })
    c_man = build_canonical_run_card(d_manual)
    assert c_man.status == "interrupted" and c_man.statusLabel == "已手动接管"
    d_bare = _write_json(tmp_path / "bare_int", {
        "run_id": "r_bare", "case_name": "c", "platform": "web", "ok": False, "outcome": "fail",
        "meta": {"interrupted": True, "fatal_error": "parent_stdin_eof"},
        "stages": [{"stage_index": 1, "status": "fail", "error": "parent_stdin_eof"}],
    })
    c_bare = build_canonical_run_card(d_bare)
    assert c_bare.status == "interrupted" and c_bare.statusLabel == "已中断"


def test_non_fail_clears_failure_kind_and_surfaces_transitions_and_recording_error(tmp_path: Path) -> None:
    s_pass = RunSummary(
        run_id="r_p", case_name="c", platform="android", ok=True, outcome="pass", passed_stages=1, total_stages=1,
        failure_kind="execution_error",
        meta={"failure_kind": "execution_error", "app_transitions": ["com.example.home", "com.example.detail"], "recording_error": "ffmpeg exited with code -9"},
        stages=[StageOutcome(run_id="r_p", stage_index=1, goal="ok", status="pass")],
    )
    assert s_pass.failure_kind is None and "failure_kind" not in s_pass.meta and s_pass.meta["initial_failure_kind"] == "execution_error"
    d_pass = _write_json(tmp_path / "pass_stale", {
        "run_id": "r_ps", "case_name": "c", "platform": "android", "ok": True, "outcome": "pass",
        "passed_stages": 1, "total_stages": 1, "failure_kind": "timeout",
        "meta": {"failure_kind": "timeout", "app_transitions": ["com.example.home", "com.example.detail"], "recording_error": "ffmpeg exited with code -9"},
        "stages": [{"stage_index": 1, "status": "pass", "audit": {"verdict": "pass", "ok": True}}],
    })
    card_p = build_canonical_run_card(d_pass)
    assert card_p.failureKind is None and card_p.appTransitions == ["com.example.home", "com.example.detail"] and card_p.recordingError == "ffmpeg exited with code -9"
    s_inc = RunSummary(
        run_id="r_i", case_name="c", platform="web", ok=False, outcome="inconclusive", inconclusive_count=1, total_stages=1,
        failure_kind="timeout", meta={"failure_kind": "timeout"}, stages=[StageOutcome(run_id="r_i", stage_index=1, goal="check", status="inconclusive")],
    )
    assert s_inc.failure_kind is None and s_inc.meta["initial_failure_kind"] == "timeout"
    d_rev = _write_json(tmp_path / "pi_override", RunSummary(
        run_id="r_rev", case_name="c", platform="web", ok=False, outcome="fail", failed_stages=1, total_stages=1,
        failure_kind="assertion_failed", meta={"failure_kind": "assertion_failed"},
        stages=[StageOutcome(run_id="r_rev", stage_index=1, goal="check", status="fail", audit=AuditResult(run_id="r_rev", stage_index=1, ok=False, verdict="fail", why="bad"))],
    ))
    apply_pi_review(d_rev, {"verdict": "override_pass", "summary": "verified on frame"}, regenerate_report=False)
    rev_sum = json.loads((d_rev / "summary.json").read_text(encoding="utf-8"))
    assert rev_sum["failure_kind"] is None and "failure_kind" not in rev_sum["meta"] and rev_sum["meta"]["initial_failure_kind"] == "assertion_failed"
    assert build_canonical_run_card(d_rev).failureKind is None


def test_append_segment_updates_total_wall_sec_and_clears_failure_kind(tmp_path: Path) -> None:
    primary = _write_json(tmp_path / "seg_primary", {
        "run_id": "seg_primary", "case_name": "c", "platform": "web", "ok": True, "outcome": "pass",
        "passed_stages": 1, "total_stages": 1, "total_steps": 2, "wall_ms": 10000.0, "total_wall_sec": 10.0,
        "failure_kind": "timeout", "meta": {"failure_kind": "timeout", "total_wall_sec": 10.0},
        "stages": [{"stage_index": 1, "goal": "open", "status": "pass", "steps": 2, "audit": {"verdict": "pass", "ok": True}}],
    })
    segment = _write_json(tmp_path / "seg_two", {
        "run_id": "seg_two", "case_name": "c", "platform": "web", "ok": True, "outcome": "pass",
        "passed_stages": 1, "total_stages": 1, "total_steps": 3, "wall_ms": 25500.0, "total_wall_sec": 25.5,
        "stages": [{"stage_index": 1, "goal": "finish", "status": "pass", "steps": 3, "audit": {"verdict": "pass", "ok": True}}],
    })
    assert append_segment_run(primary, segment, segment_label="Part 2", regenerate_report=False)["wall_sec"] == 35.5
    p_sum = json.loads((primary / "summary.json").read_text(encoding="utf-8"))
    assert p_sum["wall_ms"] == 35500.0 and p_sum["total_wall_sec"] == 35.5 and p_sum["meta"]["total_wall_sec"] == 35.5
    assert p_sum["failure_kind"] is None and "failure_kind" not in p_sum["meta"] and p_sum["meta"]["initial_failure_kind"] == "timeout"
    assert build_canonical_run_card(primary).totalWallSec == 35.5 and build_canonical_run_card(primary).failureKind is None
