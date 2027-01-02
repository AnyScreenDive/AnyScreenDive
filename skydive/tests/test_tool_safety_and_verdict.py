"""Pure zero-mock tests for tool safety metadata, write-action latch, alert forwarding, and three-state verdicts."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from PIL import Image
from skydive_agent.types import ActionCommand, ScreenFrame

from skydive_ext.devices._dispatch import dispatch_mobile_action
from skydive_ext.devices.protocol import (
    ControlResult,
    DeviceCapabilities,
    DeviceFrame,
    SystemAlertAware,
)
from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.engine.session_helpers import should_retry_session
from skydive_ext.engine.sidecar_auditor import validate_audit_payload
from skydive_ext.report.schema import AuditResult, RunSummary
from skydive_ext.report.verdict import compute_run_outcome, outcome_to_exit_code
from skydive_ext.tools.protocol import (
    DEFAULT_TOOL_TIMEOUT_MS,
    MAX_TOOL_TIMEOUT_MS,
    ToolResult,
    ToolSpec,
)
from skydive_ext.tools.remote_http_toolkit import (
    RemoteHttpToolkit,
    WriteActionLatch,
    align_locate_elements,
    should_retry_tool,
    tool_http_timeout_s,
)


def _jpeg_bytes(w: int = 16, h: int = 16, color: tuple[int, int, int] = (20, 120, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), color).save(buf, format="JPEG")
    return buf.getvalue()


def test_tool_spec_defaults_and_timeout_clamping() -> None:
    spec = ToolSpec.from_osp({"name": "submit_form", "description": "Submit"})
    assert spec.timeout_ms == DEFAULT_TOOL_TIMEOUT_MS
    assert spec.read_only is False
    assert spec.idempotent is False
    assert tool_http_timeout_s(spec) == 35.0
    assert should_retry_tool(spec) is False

    clamped = ToolSpec.from_osp({"name": "heavy", "timeoutMs": 999_999, "idempotent": True})
    assert clamped.timeout_ms == MAX_TOOL_TIMEOUT_MS
    assert tool_http_timeout_s(clamped) == 245.0
    assert should_retry_tool(clamped) is True

    ro = ToolSpec.from_osp({"name": "inspect", "timeoutMs": 100, "readOnly": True})
    assert ro.timeout_ms == 1_000
    assert should_retry_tool(ro) is True


def test_write_action_latch_prevents_retry_even_for_unknown_or_readonly_mix() -> None:
    latch = WriteActionLatch()
    ro = ToolSpec(name="page_diagnostics", description="", read_only=True)
    rw = ToolSpec(name="delete_item", description="", read_only=False)
    assert latch.record_attempt(ro) is False
    assert should_retry_session(has_write_action=latch.has_write_action) is True
    assert latch.record_attempt(rw) is True
    assert latch.attempted_write_tools == ("delete_item",)
    assert should_retry_session(has_write_action=latch.has_write_action) is False
    # Subsequent read-only calls never unlatch.
    assert latch.record_attempt(ro) is True


def test_three_state_verdict_inconclusive_is_never_passed() -> None:
    assert compute_run_outcome(passed_stages=2, failed_stages=0, inconclusive_stages=1, total_stages=3, explicit_ok=True) == "inconclusive"
    assert compute_run_outcome(passed_stages=1, failed_stages=1, inconclusive_stages=1, total_stages=3) == "fail"
    assert compute_run_outcome(passed_stages=2, failed_stages=0, inconclusive_stages=0, total_stages=2, explicit_ok=True) == "pass"
    assert outcome_to_exit_code("pass") == 0
    assert outcome_to_exit_code("fail") == 1
    assert outcome_to_exit_code("inconclusive") == 1

    aud = validate_audit_payload({"verdict": "impossible", "ok": True, "why": "popup blocked view"})
    assert aud["verdict"] == "inconclusive" and aud["ok"] is False

    res = AuditResult(run_id="r1", stage_index=1, ok=True, verdict="inconclusive", why="missing evidence")
    assert res.ok is False

    summary = RunSummary(
        run_id="r1",
        case_name="c1",
        platform="web",
        ok=True,
        passed=True,
        outcome="inconclusive",
        passed_stages=0,
        total_stages=1,
    )
    assert summary.outcome == "inconclusive"
    assert summary.ok is False
    assert summary.passed is False


class _PlainDevice:
    platform = "desktop"
    serial = "d1"
    active_target_generation = 2
    control_connected = True

    def __init__(self) -> None:
        self._alert = {"text": "Allow camera?", "buttons": ["Allow", "Deny"], "source": "osp"}

    def get_latest_frame(self) -> DeviceFrame | None:
        return DeviceFrame(b"\xff\xd8\xff\xd9", 100, 100, seq=1, meta={"target_generation": 2})

    def consume_observed_alert(self) -> dict[str, object] | None:
        obs, self._alert = self._alert, None
        return obs

    async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
        del nx, ny, hold_ms
        return ControlResult(True)


class _RecordingToolkit:
    app_id = "osp-remote"
    supported_packages = ("*",)
    has_write_action = False

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []

    def list_tools(self) -> list[ToolSpec]:
        return [ToolSpec(name="inspect_system_alert", description="Inspect alert", read_only=True)]

    async def call(self, tool_name: str, args: dict[str, object], device: object = None) -> ToolResult:
        del device
        self.calls.append((tool_name, args))
        return ToolResult(ok=True, summary="alert inspected")

    def prompt_instructions(self) -> str:
        return ""

    async def close(self) -> None:
        return None


def test_composite_executor_forwards_alert_tool_and_guards_generation() -> None:
    dev = _PlainDevice()
    assert not isinstance(dev, SystemAlertAware)
    tk = _RecordingToolkit()
    ex = CompositeMobileExecutor(dev, toolkit=tk, settle_after_action=False)  # type: ignore[arg-type]

    res = asyncio.run(ex.execute(ActionCommand(verb="app_tool", args={"name": "inspect_system_alert", "params": {}}, raw="app_tool inspect_system_alert")))
    assert res.ok is True
    assert tk.calls == [("inspect_system_alert", {})]

    stale = asyncio.run(ex.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), expected_target_generation=1))
    assert stale.ok is False and stale.error == "STALE_TARGET_GENERATION"

    ok_tap = asyncio.run(ex.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), expected_target_generation=2))
    assert ok_tap.ok is True
    assert "Allow camera?" in ex.last_action_feedback


def test_ext_runtime_uses_upstream_memory_messages_api(tmp_path: object) -> None:
    from pathlib import Path

    from skydive_agent.config import AppConfig, ContextConfig

    from skydive_ext.engine.runtime_hooks import ExtSkyDiveRuntime

    rt = ExtSkyDiveRuntime(AppConfig(context=ContextConfig(runs_dir=str(Path(str(tmp_path))))))
    rt.memory.append_user("hello", tag="u1")
    msgs = rt.memory.messages()
    assert msgs[0]["role"] == "system"
    assert msgs[1]["role"] == "user"
    assert sum(1 for m in msgs if m["role"] == "system") == 1


def test_ext_runtime_serialized_replacement_and_stop_with_upstream_lock(tmp_path: object) -> None:
    from pathlib import Path

    from skydive_agent.config import AppConfig, ContextConfig
    from skydive_agent.types import ScreenFrame

    from skydive_ext.engine.runtime_hooks import ExtSkyDiveRuntime

    class _BlockingLLM:
        cfg = None
        last_usage: dict[str, object] = {}
        last_ttft_ms: float | None = 1.0

        def __init__(self) -> None:
            self.calls = 0

        async def stream_fast_action(self, messages: list[dict[str, object]]):
            del messages
            self.calls += 1
            if self.calls == 1:
                yield "noop\n"
                await asyncio.Event().wait()
            yield 'done "ok"\n'

        async def aclose(self) -> None:
            return None

    cfg = AppConfig(context=ContextConfig(runs_dir=str(Path(str(tmp_path)) / "runs")))
    cfg.agent.auto_capture_screen = False
    cfg.agent.post_action_settle_ms = 0
    llm = _BlockingLLM()
    rt = ExtSkyDiveRuntime(
        cfg, llm=llm, frame_provider=lambda seq: ScreenFrame(b"\xff\xd8\xff\xd9", 10, 10, seq=seq)
    )

    async def _exercise() -> None:
        await rt.submit_text("first", source="test", wait=False)
        await asyncio.sleep(0.05)
        assert rt._active_task is not None and not rt._active_task.done()
        res = await rt.submit_text("second", source="test", wait=True)
        assert res["status"] == "completed"
        assert llm.calls == 2
        await rt.stop_current(reason="user_stop")
        assert rt.is_idle

    asyncio.run(_exercise())


def test_remote_toolkit_prompt_desktop_scroll_escape_and_target_url_binding() -> None:
    from skydive_ext.devices._dispatch import dispatch_mobile_action
    from skydive_ext.devices.protocol import DeviceCapabilities
    from skydive_ext.engine.prompts import build_mobile_system_prompt
    from skydive_ext.tools.protocol import ToolkitSpec
    from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

    tk_spec = ToolkitSpec(
        toolkit_id="custom",
        tools=(
            ToolSpec(
                name="inspect_node",
                description="Inspect widget",
                params={"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
                read_only=True,
            ),
            ToolSpec(
                name="goto_page",
                description="Open page URL",
                params={"type": "object", "properties": {"target": {"type": "string"}}, "required": ["target"]},
                meta_arg_bindings={"target": "target_url"},
            ),
        ),
    )
    rtk = RemoteHttpToolkit(base_url="http://127.0.0.1:1", plugin_id="p", device_id="d", toolkits=[tk_spec])
    instr = rtk.prompt_instructions()
    assert "inspect_node(id: string) [read-only]: Inspect widget" in instr
    assert "goto_page(target: string): Open page URL" in instr
    asyncio.run(rtk.close())

    desk_prompt = build_mobile_system_prompt(platform="desktop")
    web_prompt = build_mobile_system_prompt(platform="web")
    assert desk_prompt.strip() and web_prompt.strip()
    assert desk_prompt != build_mobile_system_prompt(platform="android")
    assert "locate_elements" not in web_prompt

    class _DesktopDev:
        platform = "desktop"
        serial = "vnc-1"
        active_target_generation = 1
        control_connected = True
        capabilities = DeviceCapabilities(platform="desktop", inputs=("mouse", "keyboard", "scroll"))

        def __init__(self) -> None:
            self.hovers: list[tuple[float, float]] = []
            self.scrolls: list[tuple[float, float, float, float]] = []
            self.swipes: list[tuple[float, float, float, float]] = []
            self.keys: list[str] = []
            self.backs = 0

        def get_latest_frame(self) -> DeviceFrame | None:
            return DeviceFrame(b"\xff\xd8\xff\xd9", 1000, 800, seq=1)

        async def hover(self, nx: float, ny: float) -> ControlResult:
            self.hovers.append((nx, ny))
            return ControlResult(True)

        async def scroll(self, nx: float, ny: float, dx: float, dy: float) -> ControlResult:
            self.scrolls.append((nx, ny, dx, dy))
            return ControlResult(True)

        async def swipe(self, x1: float, y1: float, x2: float, y2: float, duration_ms: int = 300) -> ControlResult:
            del duration_ms
            self.swipes.append((x1, y1, x2, y2))
            return ControlResult(True)

        async def press_key(self, key: str) -> ControlResult:
            self.keys.append(key)
            return ControlResult(True)

        async def back(self) -> ControlResult:
            self.backs += 1
            return ControlResult(True)

        async def execute(self, cmd: ActionCommand, frame: object = None) -> object:
            return await dispatch_mobile_action(self, cmd, frame, coord_space="pixel")  # type: ignore[arg-type]

    class _UrlToolkit:
        app_id = "custom"
        supported_packages = ("*",)
        has_write_action = False

        def __init__(self) -> None:
            self.calls: list[tuple[str, dict[str, object]]] = []

        def list_tools(self) -> list[ToolSpec]:
            return list(tk_spec.tools)

        async def call(self, tool_name: str, args: dict[str, object], device: object = None) -> ToolResult:
            del device
            self.calls.append((tool_name, args))
            return ToolResult(ok=True, summary="navigated")

        def prompt_instructions(self) -> str:
            return ""

        async def close(self) -> None:
            return None

    desk, url_tk = _DesktopDev(), _UrlToolkit()
    ex = CompositeMobileExecutor(desk, toolkit=url_tk, global_urls={"URL1": "https://example.org/"}, settle_after_action=False)  # type: ignore[arg-type]
    assert asyncio.run(ex.execute(ActionCommand(verb="scroll", args={"x": 500, "y": 400, "dx": 0, "dy": 120}, raw="scroll 500 400 0 120"))).ok
    assert len(desk.scrolls) == 1 and not desk.swipes
    move_cmd = ActionCommand(verb="move", args={"x": 500, "y": 400}, raw="move 500 400")
    desk_frame = desk.get_latest_frame()
    assert asyncio.run(ex.execute(move_cmd, desk_frame)).ok
    assert asyncio.run(dispatch_mobile_action(desk, move_cmd, desk_frame, coord_space="pixel")).ok
    assert desk.hovers == [(0.5, 0.5), (0.5, 0.5)]
    assert asyncio.run(ex.execute(ActionCommand(verb="press", args={"keys": ["escape"]}, raw="press escape"))).ok
    assert desk.keys == ["Escape"] and desk.backs == 0
    assert asyncio.run(ex.execute(ActionCommand(verb="open_url", args={"text": "URL1"}, raw="open_url URL1"))).ok
    assert url_tk.calls == [("goto_page", {"target": "https://example.org/"})]

    class _TouchOnlyDev(_DesktopDev):
        platform = "android"
        capabilities = DeviceCapabilities(platform="android", inputs=("touch",))

    touch_dev = _TouchOnlyDev()
    tex = CompositeMobileExecutor(touch_dev, settle_after_action=False)  # type: ignore[arg-type]
    assert asyncio.run(tex.execute(ActionCommand(verb="scroll", args={"x": 500, "y": 400, "dx": 0, "dy": 120}, raw="scroll 500 400 0 120"))).ok
    assert len(touch_dev.swipes) == 1 and not touch_dev.scrolls


def test_sidecar_auditor_stateful_kv_strong_url_and_tier2_fallback(monkeypatch: object) -> None:
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import httpx
    import pytest

    from skydive_ext.engine.sidecar_auditor import SidecarAuditor

    assert isinstance(monkeypatch, pytest.MonkeyPatch)
    for k in ("ANYSCREENDIVE_LLM_BASE_URL", "ANYSCREENDIVE_STATEFUL_KV", "SKYDIVE_STATEFUL_KV", "SKYDIVE_AUDIT_TIER2_FALLBACK_MODEL"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SKYDIVE_STRONG_BASE_URL", "https://strong-audit.example.org/v1")

    seen_models: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode("utf-8"))
            model = str(body.get("model") or "")
            seen_models.append(model)
            if model in ("t2-bad", "primary-bad"):
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                payload = json.dumps({"error": {"message": f"{model} boom"}}).encode("utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            content = json.dumps({"ok": True, "verdict": "pass", "why": "fallback ok"})
            payload = json.dumps({"choices": [{"message": {"content": content}}]}).encode("utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args: object) -> None:
            del format, args

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    async def _run_fallback() -> None:
        from skydive_agent.types import ScreenFrame

        async with httpx.AsyncClient(timeout=5.0, trust_env=False) as client:
            local_aud = SidecarAuditor(base_url="http://127.0.0.1:19999/v1", api_key="k", model="m1", client=client)
            assert local_aud._stateful_kv is False
            env_aud = SidecarAuditor(api_key="k", model="m1", client=client)
            assert env_aud._creds()[0] == "https://strong-audit.example.org/v1"

            monkeypatch.setenv("SKYDIVE_STATEFUL_KV", "1")
            assert SidecarAuditor(base_url="http://127.0.0.1:19999/v1", api_key="k", model="m1", client=client)._stateful_kv is True
            assert (
                SidecarAuditor(base_url="http://127.0.0.1:19999/v1", api_key="k", model="m1", stateful_kv=False, client=client)._stateful_kv
                is False
            )

            monkeypatch.setenv("SKYDIVE_AUDIT_TIER2_FALLBACK_MODEL", "fb-ok")
            aud = SidecarAuditor(
                base_url=f"http://127.0.0.1:{port}/v1",
                api_key="test-key",
                model="primary-bad",
                tier2_model="t2-bad",
                transient_retries=0,
                transient_retry_delay_s=0.0,
                client=client,
            )
            _, parsed, used = await aud._call_tier(
                is_tier2=True,
                prompt_text="Check screen",
                frame=ScreenFrame(jpeg_bytes=b"\xff\xd8\xff\xd9", width=1, height=1, seq=1),
                context_frames=[],
            )
            assert parsed is not None and parsed["ok"] is True and parsed["verdict"] == "pass"
            assert used == "fb-ok"
            assert seen_models == ["t2-bad", "primary-bad", "fb-ok"]

            seen_models.clear()
            dedup_aud = SidecarAuditor(
                base_url=f"http://127.0.0.1:{port}/v1",
                api_key="test-key",
                model="primary-bad",
                tier2_model="t2-bad",
                fallback_model="t2-bad",
                transient_retries=0,
                transient_retry_delay_s=0.0,
                client=client,
            )
            with pytest.raises(RuntimeError):
                await dedup_aud._call_tier(
                    is_tier2=True,
                    prompt_text="Check screen",
                    frame=ScreenFrame(jpeg_bytes=b"\xff\xd8\xff\xd9", width=1, height=1, seq=1),
                    context_frames=[],
                )
            assert seen_models == ["t2-bad", "primary-bad"]

    try:
        asyncio.run(_run_fallback())
    finally:
        server.shutdown()
        server.server_close()


def test_align_locate_elements_binds_observation_frame_coordinates() -> None:
    data: dict[str, Any] = {
        "elements": [
            {"tag": "a", "text": "Orders", "nx": 0.0734, "ny": 0.1056},
            {"tag": "button", "text": "Edge", "nx": 1.25, "ny": -0.1},
        ]
    }
    descriptions, meta = align_locate_elements(data, 1470, 827)
    assert meta == {"frame_width": 1470, "frame_height": 827, "coordinate_space": "frame_pixels"}
    first, second = data["elements"]
    assert first["fx"] == round(0.0734 * 1470) and first["fy"] == round(0.1056 * 827)
    assert first["frame_width"] == 1470 and first["frame_height"] == 827
    assert second["nx"] == 1.0 and second["ny"] == 0.0 and second["fx"] == 1470 and second["fy"] == 0
    assert "frame=1470x827" in descriptions[0] and "nx=0.0734" in descriptions[0]


def test_remote_toolkit_and_executor_use_observation_frame_screen_size() -> None:
    seen: list[dict[str, Any]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def _json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path.endswith("/tools"):
                return self._json(200, {"toolkits": [{"toolkitId": "tk", "tools": [
                    {"name": "locate_elements", "description": "loc", "readOnly": True, "idempotent": True},
                ]}]})
            return self._json(404, {"ok": False})

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode())
            seen.append(body)
            return self._json(200, {
                "ok": True, "summary": "ok",
                "data": {"generation": 1, "elements": [{"tag": "a", "text": "Orders", "nx": 0.5, "ny": 0.25}]},
            })

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"

    class _Dev:
        platform = "web"
        serial = "web-1"
        active_target_generation = 1
        control_connected = True
        capabilities = DeviceCapabilities(platform="web")

        def get_latest_frame(self) -> DeviceFrame:
            return DeviceFrame(_jpeg_bytes(), 1920, 1080, seq=1, meta={"target_generation": 1})

    async def _run() -> None:
        tk = RemoteHttpToolkit(base_url=base, plugin_id="chrome-cdp", device_id="web-1")
        try:
            await tk.fetch_manifest()
            dev = _Dev()
            ex = CompositeMobileExecutor(dev, toolkit=tk, settle_after_action=False)  # type: ignore[arg-type]
            obs = ScreenFrame(_jpeg_bytes(), 1470, 827, seq=2, ts=time.time(), mime_type="image/jpeg")
            res = await ex.call_app_tool("locate_elements", {"text": "Orders"}, frame=obs)
            assert res.ok is True
            assert seen[-1]["screenSize"] == {"width": 1470, "height": 827}
            el = res.data["elements"][0]
            assert el["fx"] == 735 and el["fy"] == 207
            assert res.data["frame_width"] == 1470 and res.data["frame_height"] == 827
            assert "frame 1470x827" in res.summary
            # Falls back to the last observation frame when call_app_tool receives frame=None.
            ex.observation_frame = obs
            res2 = await ex.call_app_tool("locate_elements", {"text": "Orders"})
            assert res2.ok is True
            assert seen[-1]["screenSize"] == {"width": 1470, "height": 827}
            # Normalized coord_space (0..1000) aligns RemoteHttpToolkit, CompositeMobileExecutor, and OspDeviceBackend click feedback.
            dev.coord_space = "normalized"  # type: ignore[attr-defined]
            res_norm_tk = await tk.call("locate_elements", {"text": "Orders"}, dev)
            assert seen[-1]["screenSize"] == {"width": 1000, "height": 1000} and res_norm_tk.data["elements"][0]["fx"] == 500
            ex_norm = CompositeMobileExecutor(dev, toolkit=tk, coord_space="normalized", settle_after_action=False)  # type: ignore[arg-type]
            res_norm_ex = await ex_norm.call_app_tool("locate_elements", {"text": "Orders"}, frame=obs)
            assert seen[-1]["screenSize"] == {"width": 1000, "height": 1000} and res_norm_ex.data["elements"][0]["fy"] == 250
            from skydive_ext.devices._feedback import resolve_dom_element_xy
            from skydive_ext.devices.osp_device import OspDeviceBackend

            osp_dev = OspDeviceBackend(base_url=base, plugin_id="chrome-cdp", device_id="web-1", platform="web", coord_space="normalized")
            osp_dev.web_toolkit = tk
            osp_dev._latest_frame = DeviceFrame(_jpeg_bytes(), 1470, 882, seq=3)
            try:
                await osp_dev._inspect_click_target(0.85, 0.338)
                assert seen[-1]["screenSize"] == {"width": 1000, "height": 1000}
                assert "@(500,250)" in osp_dev.last_click_feedback and "click(850,338)" in osp_dev.format_recent_click_diagnostics()
                assert resolve_dom_element_xy({"fx": 1250, "fy": 298}, 0, 0, cw=1000, ch=1000, fw=1470, fh=882, vw=1280, vh=720, rescale_fx=True) == (850, 338)
            finally:
                await osp_dev.stop()
        finally:
            await tk.close()

    try:
        asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()


def test_write_action_latch_respects_write_action_and_executes_only() -> None:
    navigate = ToolSpec.from_osp({"name": "navigate", "readOnly": False, "writeAction": False})
    open_app = ToolSpec.from_osp({"name": "open_app", "readOnly": False, "writeAction": False})
    write_tool = ToolSpec.from_osp({"name": "submit", "readOnly": False})
    ro = ToolSpec.from_osp({"name": "read_state", "readOnly": True})
    explicit = ToolSpec.from_osp({"name": "special", "readOnly": True, "writeAction": True})
    assert navigate.is_write_action is False and open_app.is_write_action is False
    assert write_tool.is_write_action is True and ro.is_write_action is False and explicit.is_write_action is True

    latch = WriteActionLatch()
    assert latch.record_executed(navigate) is False and latch.attempted_write_tools == ()
    assert latch.record_executed(ro) is False
    assert latch.record_executed(write_tool) is True and latch.attempted_write_tools == ("submit",)
    assert latch.record_executed(open_app) is True and latch.attempted_write_tools == ("submit",)

    calls: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def _json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            return self._json(200, {"toolkits": [{"toolkitId": "tk", "tools": [
                {"name": "navigate", "description": "nav", "readOnly": False, "writeAction": False},
                {"name": "open_app", "description": "launch", "readOnly": False, "writeAction": False},
                {"name": "submit", "description": "write", "readOnly": False},
                {"name": "failing_write", "description": "write fail", "readOnly": False},
            ]}]})

        def do_POST(self) -> None:
            name = self.path.rsplit("/", 1)[-1]
            calls.append(name)
            if name == "failing_write":
                return self._json(200, {"ok": False, "errorCode": "INVALID_ARGS", "message": "bad args"})
            return self._json(200, {"ok": True, "summary": "ok"})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"

    async def _run() -> None:
        tk = RemoteHttpToolkit(base_url=base, plugin_id="p", device_id="d")
        try:
            await tk.fetch_manifest()
            r1 = await tk.call("navigate", {})
            assert r1.ok is True and tk.has_write_action is False and tk.attempted_write_tools == ()
            r2 = await tk.call("failing_write", {})
            assert r2.ok is False and r2.error == "INVALID_ARGS: bad args"
            assert r2.data["error_details"]["message"] == "bad args"
            assert tk.has_write_action is False and tk.attempted_write_tools == ()
            r3 = await tk.call("submit", {})
            assert r3.ok is True and tk.has_write_action is True and tk.attempted_write_tools == ("submit",)
            await tk.call("open_app", {})
            assert tk.attempted_write_tools == ("submit",)
        finally:
            await tk.close()

    try:
        asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()


def _make_jpg(img: Image.Image, quality: int = 70) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    return buf.getvalue()


def _make_rt(platform: str, *, prior: tuple[int, int] | None = None, scroll_moved: bool | None = None) -> Any:
    from types import SimpleNamespace

    from skydive_ext.engine.runtime_hooks import ExtSkyDiveRuntime

    rt = ExtSkyDiveRuntime.__new__(ExtSkyDiveRuntime)
    rt.platform = platform
    rt._stage_last_action_point = prior
    rt.executor = SimpleNamespace(last_action_is_video_feed=False, device=SimpleNamespace(last_input_state_changed=False, last_scroll_moved=scroll_moved))
    return rt


def test_mobile_page_changed_uses_local_patch_diff_alongside_full_screen() -> None:
    from PIL import ImageDraw
    from skydive_agent.types import ActionResult

    from skydive_ext.engine._runtime_alerts import (
        assess_page_change,
        extract_action_point,
        visual_diff_ratio,
    )

    base = Image.new("RGB", (662, 1470), (245, 245, 245))
    draw = ImageDraw.Draw(base)
    for y in range(100, 1300, 120):
        draw.rectangle((50, y, 600, y + 30), fill=(40, 40, 40))
    changed = base.copy()
    ImageDraw.Draw(changed).rectangle((520, 810, 548, 838), fill=(220, 30, 30))
    prev_jpg, curr_jpg = _make_jpg(base), _make_jpg(changed)
    assert visual_diff_ratio(prev_jpg, curr_jpg) < 0.15
    cmd = ActionCommand(verb="click", args={"x": 610, "y": 820}, raw="click 610 820")
    res = ActionResult(command=cmd, ok=True)
    assert extract_action_point([res], verbs=frozenset({"click", "tap", "long_press", "type"}), include_drag_endpoint=True) == ((610, 820), 48)
    assessment = assess_page_change(prev_jpg, curr_jpg, (610, 820), full_threshold=0.15, local_threshold=0.004, radius=80)
    assert assessment.changed is True and assessment.visual_diff_ratio < 0.15 and assessment.local_diff_ratio >= 0.004
    rt = _make_rt("android")
    assert rt._compute_page_changed(prev_jpg, curr_jpg, [res]) is True
    assert rt._compute_page_changed(prev_jpg, prev_jpg, [res]) is False
    assert rt._compute_page_changed(prev_jpg, curr_jpg, [ActionResult(command=ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), ok=True)]) is False
    drag = ActionResult(command=ActionCommand(verb="drag", args={"x": 10, "y": 10, "x2": 610, "y2": 820}, raw="drag"), ok=True)
    assert extract_action_point([drag], verbs=frozenset({"click"}), include_drag_endpoint=True) == ((610, 820), 48)
    typed = ActionResult(command=ActionCommand(verb="type", args={"x": 610, "y": 820, "text": "3"}, raw="type 3"), ok=True)
    assert extract_action_point([typed], verbs=frozenset({"click", "tap", "long_press", "type"})) == ((610, 820), 48)


def test_mobile_page_changed_handles_small_digits_text_input_and_no_anchor() -> None:
    from PIL import ImageDraw
    from skydive_agent.types import ActionResult

    from skydive_ext.engine._runtime_alerts import extract_action_point, visual_diff_ratio

    base = Image.new("RGB", (662, 1470), (245, 245, 245))
    draw = ImageDraw.Draw(base)
    for y in range(100, 1300, 120):
        draw.rectangle((50, y, 600, y + 30), fill=(40, 40, 40))
    small_change = base.copy()
    ImageDraw.Draw(small_change).rectangle((610, 820, 617, 827), fill=(20, 20, 20))
    prev_jpg, small_jpg = _make_jpg(base), _make_jpg(small_change)
    assert visual_diff_ratio(prev_jpg, small_jpg) < 0.004
    click = ActionResult(command=ActionCommand(verb="click", args={"x": 610, "y": 820}, raw="click 610 820"), ok=True)
    typed = ActionResult(command=ActionCommand(verb="type", args={"text": "2"}, raw="type 2"), ok=True)
    input_text = ActionResult(command=ActionCommand(verb="input_text", args={"text": "2"}, raw="input_text 2"), ok=True)
    assert extract_action_point([typed], verbs=frozenset({"click", "type"}), prior_point=(610, 820)) == ((610, 820), 48)
    assert extract_action_point([input_text], verbs=frozenset({"input_text"}), prior_point=(250, 180)) == ((250, 180), 48)
    assert extract_action_point([typed], verbs=frozenset({"click", "type"})) is None
    assert _make_rt("android")._compute_page_changed(prev_jpg, small_jpg, [click]) is True
    rt_text = _make_rt("android")
    assert rt_text._compute_page_changed(prev_jpg, small_jpg, [click]) is True
    assert rt_text._compute_page_changed(prev_jpg, small_jpg, [typed]) is True
    assert rt_text._compute_page_changed(prev_jpg, small_jpg, [input_text]) is True
    moderate_change = base.copy()
    ImageDraw.Draw(moderate_change).rectangle((100, 100, 299, 179), fill=(220, 30, 30))
    moderate_jpg = _make_jpg(moderate_change)
    assert 0.004 <= visual_diff_ratio(prev_jpg, moderate_jpg) < 0.15
    press = ActionResult(command=ActionCommand(verb="press", args={"keys": ["select_all"]}, raw="press select_all"), ok=True)
    rt_no_anchor = _make_rt("android")
    assert rt_no_anchor._compute_page_changed(prev_jpg, moderate_jpg, [press]) is True
    assert rt_no_anchor._compute_page_changed(prev_jpg, prev_jpg, [press]) is False
    scroll = ActionResult(command=ActionCommand(verb="scroll", args={"x": 100, "y": 200, "dx": 0, "dy": 400}, raw="scroll"), ok=True)
    assert _make_rt("web", scroll_moved=False)._compute_page_changed(prev_jpg, moderate_jpg, [scroll]) is False


def test_composite_executor_tracks_gui_writes_and_write_action_tools() -> None:
    class _Dev:
        platform = "desktop"
        serial = "d1"
        active_target_generation = 1
        control_connected = True
        capabilities = DeviceCapabilities(platform="desktop", inputs=("mouse", "keyboard", "scroll"))

        def get_latest_frame(self) -> DeviceFrame:
            return DeviceFrame(_jpeg_bytes(), 1000, 800, seq=1, meta={"target_generation": 1})

        def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
            del delta_ms
            return None

        async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
            del nx, ny, hold_ms
            return ControlResult(True)

        async def type_text(self, text: str) -> ControlResult:
            del text
            return ControlResult(True)

        async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
            del nx1, ny1, nx2, ny2, duration_ms
            return ControlResult(True)

        async def execute(self, cmd: ActionCommand, frame: ScreenFrame | None = None) -> Any:
            return await dispatch_mobile_action(self, cmd, frame, coord_space="pixel")

    class _Tk:
        app_id = "tk"
        supported_packages = ("*",)
        has_write_action = False
        attempted_write_tools: tuple[str, ...] = ()

        def __init__(self, *, fail_write: bool = False) -> None:
            self.fail_write = fail_write
            self.calls: list[str] = []

        def list_tools(self) -> list[ToolSpec]:
            return [
                ToolSpec(name="navigate", description="nav", read_only=False, write_action=False),
                ToolSpec(name="submit", description="write", read_only=False),
            ]

        async def call(self, tool_name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
            del args, device
            self.calls.append(tool_name)
            if tool_name == "submit" and self.fail_write:
                return ToolResult(ok=False, summary="rejected", error="INVALID_ARGS")
            return ToolResult(ok=True, summary="ok")

        def prompt_instructions(self) -> str:
            return ""

        async def close(self) -> None:
            return None

    frame = ScreenFrame(_jpeg_bytes(), 1000, 800, seq=1, ts=time.time(), mime_type="image/jpeg")
    ex = CompositeMobileExecutor(_Dev(), toolkit=_Tk(), settle_after_action=False)  # type: ignore[arg-type]
    assert asyncio.run(ex.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), frame)).ok
    assert ex.has_write_action is True and "click" in ex.attempted_write_tools
    assert asyncio.run(ex.execute(ActionCommand(verb="scroll", args={"x": 10, "y": 10, "dx": 0, "dy": 100}, raw="scroll"), frame)).ok
    assert "scroll" not in ex.attempted_write_tools

    ex2 = CompositeMobileExecutor(_Dev(), toolkit=_Tk(), settle_after_action=False)  # type: ignore[arg-type]
    assert asyncio.run(ex2.execute(ActionCommand(verb="app_tool", args={"name": "navigate", "params": {}}, raw="app_tool navigate"), frame)).ok
    assert ex2.has_write_action is False and ex2.attempted_write_tools == []
    assert asyncio.run(ex2.execute(ActionCommand(verb="app_tool", args={"name": "submit", "params": {}}, raw="app_tool submit"), frame)).ok
    assert ex2.has_write_action is True and ex2.attempted_write_tools == ["submit"]

    ex3 = CompositeMobileExecutor(_Dev(), toolkit=_Tk(fail_write=True), settle_after_action=False)  # type: ignore[arg-type]
    res = asyncio.run(ex3.execute(ActionCommand(verb="app_tool", args={"name": "submit", "params": {}}, raw="app_tool submit"), frame))
    assert res.ok is False and ex3.has_write_action is False and ex3.attempted_write_tools == []

    ex_ro = CompositeMobileExecutor(_Dev(), toolkit=_Tk(), settle_after_action=False, has_write_action=False)  # type: ignore[arg-type]
    assert asyncio.run(ex_ro.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), frame)).ok
    assert asyncio.run(ex_ro.execute(ActionCommand(verb="type", args={"text": "3"}, raw="type 3"), frame)).ok
    assert ex_ro.has_write_action is False and ex_ro.attempted_write_tools == []
    assert should_retry_session(has_write_action=False, executor=ex_ro) is True
    assert asyncio.run(ex_ro.execute(ActionCommand(verb="app_tool", args={"name": "submit", "params": {}}, raw="app_tool submit"), frame)).ok
    assert ex_ro.has_write_action is True and ex_ro.attempted_write_tools == ["submit"]
    assert should_retry_session(has_write_action=False, executor=ex_ro) is False

    ex_write = CompositeMobileExecutor(_Dev(), toolkit=_Tk(), settle_after_action=False, has_write_action=True)  # type: ignore[arg-type]
    assert asyncio.run(ex_write.execute(ActionCommand(verb="click", args={"x": 10, "y": 10}, raw="click 10 10"), frame)).ok
    assert ex_write.has_write_action is True and ex_write.attempted_write_tools == ["click"]

    taps_unk: list[int] = []

    class _UnkDev(_Dev):
        async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
            del nx, ny, hold_ms
            taps_unk.append(1)
            return ControlResult(False, "PLUGIN_TIMEOUT", raw={"outcomeUnknown": True})

    ex_unk = CompositeMobileExecutor(_UnkDev(), settle_after_action=False)  # type: ignore[arg-type]
    r_dbl = asyncio.run(ex_unk.execute(ActionCommand(verb="double_click", args={"x": 10, "y": 10}, raw="double_click 10 10"), frame))
    assert r_dbl.ok is False and getattr(r_dbl, "outcome_unknown", False) is True and getattr(r_dbl, "fatal", False) is True
    assert len(taps_unk) == 1
    taps_unk.clear()
    r_disp = asyncio.run(dispatch_mobile_action(_UnkDev(), ActionCommand(verb="double_click", args={"x": 10, "y": 10}, raw="double_click 10 10"), frame))
    assert r_disp.ok is False and getattr(r_disp, "outcome_unknown", False) is True and getattr(r_disp, "fatal", False) is True
    assert len(taps_unk) == 1


def test_web_page_changed_uses_prior_anchor_local_patch_and_light_full_fallback() -> None:
    from PIL import ImageDraw
    from skydive_agent.types import ActionResult

    from skydive_ext.engine._runtime_alerts import visual_diff_ratio

    base = Image.new("RGB", (1280, 800), (245, 245, 245))
    draw = ImageDraw.Draw(base)
    for y in range(80, 760, 100):
        draw.rectangle((60, y, 1220, y + 24), fill=(40, 40, 40))
    small = base.copy()
    ImageDraw.Draw(small).rectangle((474, 410, 482, 418), fill=(20, 20, 20))
    prev_jpg, small_jpg = _make_jpg(base), _make_jpg(small)
    assert visual_diff_ratio(prev_jpg, small_jpg) < 0.004
    click = ActionResult(command=ActionCommand(verb="click", args={"x": 471, "y": 414}, raw="click 471 414"), ok=True)
    press = ActionResult(command=ActionCommand(verb="press", args={"keys": ["m"]}, raw="press m"), ok=True)
    typed = ActionResult(command=ActionCommand(verb="type", args={"text": "5/1/2022"}, raw="type 5/1/2022"), ok=True)
    rt = _make_rt("web")
    assert rt._compute_page_changed(prev_jpg, small_jpg, [click]) is True and rt._stage_last_action_point == (471, 414)
    assert rt._compute_page_changed(prev_jpg, small_jpg, [press]) is True
    assert rt._compute_page_changed(prev_jpg, small_jpg, [typed]) is True
    assert rt._compute_page_changed(prev_jpg, prev_jpg, [press]) is False
    rt_click = _make_rt("web")
    assert rt_click._compute_page_changed(prev_jpg, prev_jpg, [click]) is False
    assert rt_click._compute_page_changed(prev_jpg, small_jpg, [press]) is True
    moderate = base.copy()
    ImageDraw.Draw(moderate).rectangle((100, 100, 260, 220), fill=(220, 30, 30))
    moderate_jpg = _make_jpg(moderate)
    assert 0.004 <= visual_diff_ratio(prev_jpg, moderate_jpg) < 0.03
    rt_plain = _make_rt("web")
    assert rt_plain._compute_page_changed(prev_jpg, moderate_jpg, [press]) is True
    assert rt_plain._compute_page_changed(prev_jpg, prev_jpg, [press]) is False


def test_page_changed_global_diff_wide_band_dom_state_and_readonly_tool() -> None:
    from PIL import ImageDraw
    from skydive_agent.types import ActionResult

    from skydive_ext.engine._runtime_alerts import (
        ExtActionResult,
        assess_page_change,
        visual_diff_ratio,
    )
    from skydive_ext.engine.runtime_hooks import _is_readonly_app_tool_result

    base = Image.new("RGB", (1280, 800), (245, 245, 245))
    shifted_band = base.copy()
    ImageDraw.Draw(shifted_band).rectangle((420, 394, 444, 406), fill=(25, 25, 25))
    prev_jpg, band_jpg = _make_jpg(base, 75), _make_jpg(shifted_band, 75)
    assert visual_diff_ratio(prev_jpg, band_jpg) < 0.004
    band_res = assess_page_change(prev_jpg, band_jpg, (200, 400), full_threshold=0.004, local_threshold=0.002, radius=48, horizontal_band_half_height=48)
    assert band_res.changed is True and band_res.local_diff_ratio == 0.0 and band_res.band_diff_ratio >= 0.001
    global_mod = base.copy()
    ImageDraw.Draw(global_mod).rectangle((900, 620, 1080, 740), fill=(220, 40, 40))
    mod_jpg = _make_jpg(global_mod, 75)
    assert 0.004 <= visual_diff_ratio(prev_jpg, mod_jpg) < 0.03
    rt = _make_rt("web", prior=(200, 400))
    click = ActionResult(command=ActionCommand(verb="click", args={"x": 200, "y": 400}, raw="click 200 400"), ok=True)
    typed = ActionResult(command=ActionCommand(verb="type", args={"text": "hello"}, raw="type hello"), ok=True)
    assert rt._compute_page_changed(prev_jpg, mod_jpg, [click]) is True
    assert rt._compute_page_changed(prev_jpg, band_jpg, [typed]) is True
    assert rt._compute_page_changed(prev_jpg, prev_jpg, [ExtActionResult(command=typed.command, ok=True, meta={"dom_state_changed": True})]) is True
    assert _is_readonly_app_tool_result(ExtActionResult(command=ActionCommand(verb="app_tool", args={"name": "custom_read"}, raw="app_tool custom_read"), ok=True, meta={"read_only": True})) is True
    assert _is_readonly_app_tool_result(ActionResult(command=ActionCommand(verb="app_tool", args={"name": "custom_write"}, raw="app_tool custom_write"), ok=True)) is False


def test_inconclusive_consistency_and_auditor_parse_failure() -> None:
    from skydive_agent.types import ScreenFrame

    from skydive_ext.engine._audit_helpers import (
        format_frame_label_items,
        format_stage_actions_and_facts,
    )
    from skydive_ext.engine.replan_policy import detect_superseded_stage_indices
    from skydive_ext.engine.sidecar_auditor import SidecarAuditor
    from skydive_ext.report.schema import AuditResult, StageOutcome
    from skydive_ext.report.verdict import count_effective_assertions

    aud_err = SidecarAuditor(enabled=False, client=None)  # type: ignore[arg-type]
    fr = ScreenFrame(jpeg_bytes=_jpeg_bytes(), width=100, height=100, seq=1, ts=1.0, mime_type="image/jpeg")
    res = aud_err._finalize_audit_result(
        stage_index=1, parsed=None, raw_fallback="bad json", tier=1, used_model="m",
        t0=time.perf_counter(), frame_paths=[], settled_frame=fr,
    )
    assert res.verdict == "inconclusive" and res.ok is False

    labels = format_frame_label_items([{"action": "stage_start"}, {"action": "stage_settled"}], english=True)
    assert "BEFORE" in labels[0] and "AFTER" in labels[1]
    ab, _ = format_stage_actions_and_facts({}, {"executed_actions": "- click 1 2 -> OK", "has_pre_stage_baseline": "true"}, english=True)
    assert "Executed actions" in ab and "BEFORE" in ab

    s1 = StageOutcome(run_id="r", stage_index=1, goal="g", status="pass", audit=AuditResult(run_id="r", stage_index=1, ok=False, verdict="inconclusive", why="x"))
    assert 1 in detect_superseded_stage_indices([s1], triggering_stage_index=2, new_plan_steps=[], step_meta_by_index={})
    tot, p_c, f_c, i_c = count_effective_assertions(
        [1], {1: {"status": "pass"}},
        {1: {"verdict": "inconclusive", "ok": False, "key_points_checked": [{"ok": False, "point": "p"}]}}, {},
    )
    assert (tot, p_c, f_c, i_c) == (1, 0, 0, 1)
