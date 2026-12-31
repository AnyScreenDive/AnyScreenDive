"""Zero-mock tests for local ADB fixes, proxy bypass rules, watchdog guard, and generic extension hooks."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from PIL import Image
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

from skydive_ext.devices.h264_decoder import H264StreamDecoder
from skydive_ext.devices.local_adb import LocalAdbDeviceBackend
from skydive_ext.devices.protocol import ControlResult, DeviceCapabilities, DeviceFrame
from skydive_ext.engine._parent_watchdog import (
    RunWatchdogGuard,
    active_watchdog_guards,
    flush_active_watchdog_guards,
)
from skydive_ext.engine.batch_runner import BatchConfig, run_batch
from skydive_ext.engine.case_loader import CaseEntry
from skydive_ext.engine.credentials import register_direct_host_suffixes, resolve_http_proxy
from skydive_ext.engine.splitter import (
    SplitPlan,
    SplitStep,
    _normalize_plan,
    replan_case_intent,
    split_case_intent,
)
from skydive_ext.engine.structured_llm import (
    build_reasoning_payload_fields,
    call_structured_json_with_repair,
)
from skydive_ext.report.unified_html_report import (
    ReportBrandTheme,
    register_report_brand_theme,
    render_unified_html_report,
)


def _write_fake_adb(tmp_path: Path) -> Path:
    png_path = tmp_path / "sample.png"
    Image.new("RGB", (320, 640), (40, 120, 220)).save(png_path, format="PNG")
    script = tmp_path / "fake_adb.py"
    script.write_text(
        f"#!{sys.executable}\n"
        "import sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "if 'devices' in args:\n"
        "    print('List of devices attached')\n"
        "    print('emu-test\\tdevice')\n"
        "elif 'wm' in args and 'size' in args:\n"
        "    print('Physical size: 1080x2400')\n"
        "elif 'screencap' in args:\n"
        f"    sys.stdout.buffer.write(Path({str(png_path)!r}).read_bytes())\n"
        "else:\n"
        "    sys.exit(1)\n",
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IRUSR)
    return script


def test_local_adb_coord_space_jpeg_quality_and_pull_only_wait_for_frame(tmp_path: Path) -> None:
    fake_adb = _write_fake_adb(tmp_path)

    async def _exercise() -> None:
        backend = LocalAdbDeviceBackend(
            serial="emu-test",
            adb_path=str(fake_adb),
            coord_space="normalized",
            max_edge=640,
            jpeg_quality=70,
        )
        assert backend._executor.coord_space == "normalized"
        await backend.start()
        try:
            fr = await backend.capture_screen_frame(seq=1, max_edge=640, quality=70)
            assert fr.jpeg_bytes.startswith(b"\xff\xd8")
            assert (fr.width, fr.height) == (320, 640)

            t0 = time.monotonic()
            fr2 = await backend.wait_for_frame(fr.seq, timeout_ms=2000)
            assert fr2 is not None and fr2.seq > fr.seq
            assert (time.monotonic() - t0) < 1.5

            # Pre-pushed newer ring frame is returned immediately without spawning adb.
            pushed = backend.ring.push(jpeg_bytes=b"\xff\xd8\xff\xd9", width=10, height=20, source="push")
            got = await backend.wait_for_frame(fr2.seq, timeout_ms=200)
            assert got is pushed
        finally:
            await backend.stop()

        assert await backend.wait_for_frame(0, timeout_ms=200) is None

        offline = LocalAdbDeviceBackend(serial="emu-test", adb_path=str(tmp_path / "missing-adb"))
        await offline.start()
        try:
            t1 = time.monotonic()
            assert await offline.wait_for_frame(0, timeout_ms=2000) is None
            assert (time.monotonic() - t1) < 0.8
        finally:
            await offline.stop()

    asyncio.run(_exercise())


def test_resolve_http_proxy_honors_both_no_proxy_cases_and_direct_suffixes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.example:8080")
    monkeypatch.setenv("http_proxy", "http://proxy.example:8080")
    monkeypatch.setenv("no_proxy", "::1,lower.example")
    monkeypatch.setenv("NO_PROXY", "::1,UPPER.example")

    register_direct_host_suffixes((), replace=True)
    try:
        assert resolve_http_proxy("http://api.upper.example/v1") is None
        assert resolve_http_proxy("http://api.lower.example/v1") is None
        assert resolve_http_proxy("http://api.public.example/v1") == "http://proxy.example:8080"
        assert resolve_http_proxy("http://api.corp.example/v1") == "http://proxy.example:8080"

        registered = register_direct_host_suffixes([".corp.example", "lan.example"])
        assert registered == ("corp.example", "lan.example")
        assert resolve_http_proxy("http://corp.example/v1") is None
        assert resolve_http_proxy("http://api.corp.example/v1") is None
        assert resolve_http_proxy("http://api.notcorp.example/v1") == "http://proxy.example:8080"
        assert resolve_http_proxy("http://svc.lan.example/v1") is None

        monkeypatch.setenv("no_proxy", "*")
        assert resolve_http_proxy("http://api.public.example/v1") is None
    finally:
        register_direct_host_suffixes((), replace=True)


def test_run_watchdog_guard_lifecycle() -> None:
    events: list[str] = []

    class _WatchdogStub:
        def start(self) -> None:
            events.append("start")

        def mark_flushed(self) -> None:
            events.append("flushed")

        def stop(self) -> None:
            events.append("stop")

    with RunWatchdogGuard(
        watchdog=_WatchdogStub(),
        on_eof=lambda: events.append("eof1"),
        on_dispose=lambda: events.append("dispose1"),
        auto_start=True,
    ) as g1:
        assert g1.active is True and g1.disposed is False
        assert g1 in active_watchdog_guards()
        with RunWatchdogGuard(
            on_eof=lambda: events.append("eof2"),
            on_dispose=lambda: events.append("dispose2"),
        ) as g2:
            assert flush_active_watchdog_guards() == 2
            assert flush_active_watchdog_guards() == 2
            assert events == ["start", "eof2", "eof1"]
        assert g2.disposed is True
        assert g2 not in active_watchdog_guards()
    assert g1.disposed is True
    assert g1 not in active_watchdog_guards()
    g1.dispose()
    g1.trigger_eof()
    assert events == ["start", "eof2", "eof1", "dispose2", "flushed", "stop", "dispose1"]

    cleaned: list[bool] = []
    with pytest.raises(RuntimeError, match="boom"), RunWatchdogGuard(on_dispose=lambda: cleaned.append(True)):
        raise RuntimeError("boom")
    assert cleaned == [True]
    assert active_watchdog_guards() == ()


def test_batch_runner_release_package_and_run_id_hooks(tmp_path: Path) -> None:
    opened_pkgs: list[str] = []
    release_flags: list[bool] = []
    zero_arg_releases: list[str] = []

    class _StubDevice:
        def __init__(self, serial: str, *, fail_start: bool = False) -> None:
            self.platform = "android"
            self.serial = serial
            self.control_connected = True
            self.capabilities = DeviceCapabilities(platform="android")
            self._fail_start = fail_start

        async def start(self) -> None:
            if self._fail_start:
                raise RuntimeError("device offline")

        async def stop(self) -> None:
            return None

        def get_latest_frame(self) -> DeviceFrame | None:
            return DeviceFrame(b"\xff\xd8\xff\xd9", 100, 100, seq=1)

        def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
            del delta_ms
            return self.get_latest_frame()

        async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
            del after_seq, timeout_ms
            return self.get_latest_frame()

        async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> ScreenFrame:
            del max_edge, quality
            return ScreenFrame(b"\xff\xd8\xff\xd9", 100, 100, seq=seq)

        async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
            del nx, ny, hold_ms
            return ControlResult(True)

        async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
            del nx1, ny1, nx2, ny2, duration_ms
            return ControlResult(True)

        async def back(self) -> ControlResult:
            return ControlResult(True)

        async def home(self) -> ControlResult:
            return ControlResult(True)

        async def press_enter(self) -> ControlResult:
            return ControlResult(True)

        async def type_text(self, text: str) -> ControlResult:
            del text
            return ControlResult(True)

        async def clear_text(self, count: int = 20) -> ControlResult:
            del count
            return ControlResult(True)

        async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
            del restart, schema
            opened_pkgs.append(package_name)
            return ControlResult(True)

        async def execute(self, cmd: ActionCommand, frame: ScreenFrame | None = None) -> ActionResult:
            del frame
            return ActionResult(cmd, True)

        async def start_recording(self, output_path: str) -> bool:
            del output_path
            return False

        async def stop_recording(self) -> str | None:
            return None

    class _DoneLLM:
        cfg = None
        last_usage: dict[str, Any] = {}
        last_ttft_ms: float | None = 1.0

        async def stream_fast_action(self, messages: list[dict[str, Any]]):
            del messages
            yield 'done "ok"'

        async def aclose(self) -> None:
            return None

    cases = [
        CaseEntry(id="case_ok", title="Check home", raw_goal="check home", platforms=("android",)),
        CaseEntry(id="case_fail", title="Check fail", raw_goal="check fail", platforms=("android",)),
    ]

    async def _device_factory(platform: str, case: CaseEntry):
        del platform
        if case.id == "case_fail":
            async def _rel(unhealthy: bool) -> None:
                release_flags.append(unhealthy)

            return _StubDevice("s-fail", fail_start=True), _rel

        async def _rel_ok(unhealthy: bool) -> None:
            release_flags.append(unhealthy)

        return _StubDevice("s-ok"), _rel_ok

    async def _split(case: CaseEntry) -> SplitPlan:
        return SplitPlan(steps=[SplitStep(index=1, action=case.raw_goal)], raw_goal=case.raw_goal)

    summaries = asyncio.run(
        run_batch(
            BatchConfig(
                cases=cases,
                platforms=("android",),
                android_concurrency=1,
                runs_dir=str(tmp_path / "batch1"),
                enable_audit=False,
                base_url="http://127.0.0.1:9/v1",
                api_key="k",
                model="m",
            ),
            device_factory=_device_factory,
            llm_factory=_DoneLLM,
            splitter_fn=_split,
            package_resolver=lambda plat, c: f"com.example.{plat}.{c.id}",
            run_id_fn=lambda plat, c, ts: f"custom-{plat}-{c.id}-{ts}",
        )
    )
    by_case = {s.case_name: s for s in summaries}
    assert by_case["case_ok"].run_id.startswith("custom-android-case_ok-")
    assert by_case["case_fail"].run_id.startswith("custom-android-case_fail-")
    assert opened_pkgs == ["com.example.android.case_ok"]
    assert sorted(release_flags) == [False, True]

    # Backwards-compatible zero-arg release_cb still works.
    async def _zero_arg_factory(platform: str, case: CaseEntry):
        del platform, case

        async def _rel() -> None:
            zero_arg_releases.append("released")

        return _StubDevice("s-compat"), _rel

    asyncio.run(
        run_batch(
            BatchConfig(
                cases=[cases[0]],
                platforms=("android",),
                runs_dir=str(tmp_path / "batch2"),
                enable_audit=False,
                base_url="http://127.0.0.1:9/v1",
                api_key="k",
                model="m",
            ),
            device_factory=_zero_arg_factory,
            llm_factory=_DoneLLM,
            splitter_fn=_split,
        )
    )
    assert zero_arg_releases == ["released"]


def test_h264_decoder_public_config_video_reconfigure_api(tmp_path: Path) -> None:
    log_file = tmp_path / "ffmpeg_log.jsonl"
    fake_ffmpeg = tmp_path / "fake_ffmpeg.py"
    fake_ffmpeg.write_text(
        f"#!{sys.executable}\n"
        "import json, sys\n"
        f"log = open({str(log_file)!r}, 'ab')\n"
        "log.write((json.dumps({'argv': sys.argv[1:]}) + '\\n').encode())\n"
        "log.flush()\n"
        "if '-h' in sys.argv:\n"
        "    print('-fps_mode')\n"
        "    sys.exit(0)\n"
        "while True:\n"
        "    chunk = sys.stdin.buffer.read1(4096) if hasattr(sys.stdin.buffer, 'read1') else sys.stdin.buffer.read(64)\n"
        "    if not chunk:\n"
        "        break\n"
        "    log.write(chunk)\n"
        "    log.flush()\n",
        encoding="utf-8",
    )
    fake_ffmpeg.chmod(fake_ffmpeg.stat().st_mode | stat.S_IXUSR | stat.S_IRUSR)

    dec = H264StreamDecoder(320, 240, ffmpeg_bin=str(fake_ffmpeg))
    cfg = b"\x00\x00\x00\x01\x67CONFIG"
    idr = b"\x00\x00\x00\x01\x65IDR"
    delta = b"\x00\x00\x00\x01\x41DELTA"
    assert dec.feed_config(b"") is False
    assert dec.feed_video(b"") is False
    assert dec.feed_config(cfg) is True
    assert dec._last_config == cfg

    with pytest.raises(ValueError):
        dec.reconfigure(0, 240)
    assert dec.reconfigure(480, 270, restart=False) is True
    assert (dec.out_w, dec.out_h) == (480, 270)
    assert dec._last_config == cfg

    assert dec.start() is True
    try:
        assert dec.feed_video(idr, pts_us=10, is_keyframe=True) is True
        assert dec.feed_video(delta, pts_us=20, is_keyframe=False) is True
        assert dec.reconfigure(640, 360) is True
        assert (dec.out_w, dec.out_h) == (640, 360)
        assert dec.feed_video(cfg + idr, pts_us=30, is_keyframe=True) is True
        time.sleep(0.1)
    finally:
        dec.stop()

    raw = log_file.read_bytes()
    assert b"scale=480:270" in raw
    assert b"scale=640:360" in raw
    assert cfg + idr in raw
    assert cfg + cfg + idr not in raw
    assert delta in raw
    assert os.path.exists(log_file)


def test_structured_llm_slot_id_and_fallback_fn() -> None:
    seen_payloads: list[dict[str, Any]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen_payloads.append(body)
            if len(seen_payloads) == 1:
                raw = b'{"error":"bad option"}'
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true}'}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    public_fields = build_reasoning_payload_fields(
        base_url="https://api.deepseek.com/v1",
        model="deepseek-chat",
        dialect="deepseek",
        attempt=0,
        initial_reasoning="none",
        initial_max_tokens=1024,
        stateful_kv=False,
        slot_id=5,
    )
    assert "id_slot" not in public_fields

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    fb_calls: list[tuple[int, str]] = []

    def _fallback(code: int, text: str) -> bool:
        fb_calls.append((code, text))
        return len(fb_calls) == 1

    try:
        res = asyncio.run(
            call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "hi"}],
                validator=lambda obj: obj,
                base_url=base,
                api_key="test-key",
                model="local-model",
                stateful_kv=True,
                slot_id=3,
                max_repair_rounds=0,
                fallback_fn=_fallback,
            )
        )
    finally:
        srv.shutdown()
        srv.server_close()

    assert res.value == {"ok": True}
    assert len(seen_payloads) == 2
    assert seen_payloads[0]["id_slot"] == 3
    assert seen_payloads[1]["id_slot"] == 3
    assert len(fb_calls) == 1 and fb_calls[0][0] == 400


def test_splitter_post_normalize_plan_hook(tmp_path: Path) -> None:
    calls: list[str] = []

    def _hook(plan: SplitPlan) -> SplitPlan:
        calls.append(plan.raw_goal)
        plan.steps[0].action = f"[hooked] {plan.steps[0].action}"
        return plan

    direct = _normalize_plan(
        {"steps": [{"index": 1, "action": "tap button"}]},
        None,
        raw_goal="demo",
        post_normalize_plan=_hook,
    )
    assert direct.steps[0].action == "[hooked] tap button"

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            self.rfile.read(length)
            payload = {"steps": [{"index": 1, "action": "open settings", "assert_spec": ""}]}
            raw = json.dumps({"choices": [{"message": {"content": json.dumps(payload)}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    cache_dir = tmp_path / "split_cache"
    try:
        p1 = asyncio.run(
            split_case_intent(
                "Open settings page",
                base_url=base,
                api_key="k",
                model="m",
                cache_dir=cache_dir,
                use_cache=True,
                max_repair_rounds=0,
                post_normalize_plan=_hook,
            )
        )
        p2 = asyncio.run(
            split_case_intent(
                "Open settings page",
                base_url=base,
                api_key="k",
                model="m",
                cache_dir=cache_dir,
                use_cache=True,
                max_repair_rounds=0,
                post_normalize_plan=_hook,
            )
        )
        p3 = asyncio.run(
            replan_case_intent(
                "Open settings page",
                replan_reason="retry",
                base_url=base,
                api_key="k",
                model="m",
                max_repair_rounds=0,
                post_normalize_plan=_hook,
            )
        )
    finally:
        srv.shutdown()
        srv.server_close()

    assert p1.steps[0].action == "[hooked] open settings"
    assert p2.steps[0].action == "[hooked] open settings"
    assert p3.steps[0].action == "[hooked] open settings"
    assert len(calls) == 4


def test_unified_html_report_brand_theme_hooks(tmp_path: Path) -> None:
    run_dir = tmp_path / "report_run"
    run_dir.mkdir()
    (run_dir / "summary.json").write_text(
        json.dumps({"run_id": "report_run", "platform": "android", "ok": True, "outcome": "pass", "stages": []}),
        encoding="utf-8",
    )
    register_report_brand_theme(None)
    try:
        default_html = render_unified_html_report(run_dir)
        assert 'data-theme="light"' in default_html
        assert "AnyScreenDive Automation Report · Skydive Report" in default_html
        assert 'class="brand-badge"' not in default_html

        custom = ReportBrandTheme(
            report_title_suffix="Custom Suite",
            default_report_title="Custom Title",
            default_theme="dark",
            extra_css=".custom{color:red}</style><script>bad()</script>",
            brand_label="ACME",
        )
        custom_html = render_unified_html_report(run_dir, brand_theme=custom)
        assert 'data-theme="dark"' in custom_html
        assert "Custom Title · Custom Suite" in custom_html
        assert '<span class="brand-badge">ACME</span>' in custom_html
        assert "<\\/style><script>bad()</script>" in custom_html

        register_report_brand_theme(ReportBrandTheme(report_title_suffix="Registered Brand", brand_label="LAB"))
        reg_html = render_unified_html_report(run_dir)
        assert "Registered Brand" in reg_html
        assert '<span class="brand-badge">LAB</span>' in reg_html
    finally:
        register_report_brand_theme(None)
