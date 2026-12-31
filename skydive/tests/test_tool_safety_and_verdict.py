"""Pure zero-mock tests for tool safety metadata, write-action latch, alert forwarding, and three-state verdicts."""

from __future__ import annotations

import asyncio

from skydive_agent.types import ActionCommand

from skydive_ext.devices.protocol import ControlResult, DeviceFrame, SystemAlertAware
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
    WriteActionLatch,
    should_retry_tool,
    tool_http_timeout_s,
)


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
    assert "Desktop" in desk_prompt
    assert "Android navigation bar" not in desk_prompt
    assert "scroll X Y DX DY" in desk_prompt and "press escape" in desk_prompt
    assert "locate_elements" not in build_mobile_system_prompt(platform="web")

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
