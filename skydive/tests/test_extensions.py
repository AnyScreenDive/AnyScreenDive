"""Zero-mock tests for `SkydiveExtensionPack` hooks and pre-navigation OSP Web fixtures."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from PIL import Image
from skydive_agent.config import AppConfig, LLMConfig
from skydive_agent.types import ActionCommand, ActionResult

from skydive_ext import (
    SkydiveExtensionPack,
    get_active_extension,
    run_cli,
    set_active_extension,
    use_extension,
)
from skydive_ext.devices.protocol import ControlResult, DeviceCapabilities, DeviceFrame
from skydive_ext.devices.settle import SettleOptions, TransientPeakDetector, resolve_settle_options
from skydive_ext.engine import credentials as _cr
from skydive_ext.engine import parser_ext as _pe
from skydive_ext.engine import prompts as _pr
from skydive_ext.engine import sidecar_auditor as _sa
from skydive_ext.engine import splitter as _sp
from skydive_ext.engine import structured_llm as _sllm
from skydive_ext.engine.composite_executor import CompositeMobileExecutor
from skydive_ext.engine.llm_hooks import ExtDualModeLLM
from skydive_ext.engine.runtime_hooks import ExtSkyDiveRuntime
from skydive_ext.engine.session_helpers import SessionConfig, _enrich_tool_args
from skydive_ext.engine.session_runner import run_session
from skydive_ext.extensions import (
    DEFAULT_EXTENSION_PACK,
    ActionParserHooks,
    AuditorPolicyHooks,
    CompositeActionHooks,
    CoordinatorHooks,
    CredentialResolverHooks,
    PromptHooks,
    ReportBrandingHooks,
    SettlePolicyHooks,
    StructuredLlmFallbackHooks,
)
from skydive_ext.report.html_report import write_batch_report, write_html_report
from skydive_ext.tools.protocol import ToolResult, ToolSpec


def _make_jpeg_bytes(color: tuple[int, int, int] = (40, 90, 160), size: tuple[int, int] = (320, 240)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format="JPEG", quality=75)
    return buf.getvalue()


class _FixtureToolkit:
    app_id = "fixture-tk"
    supported_packages = ("*",)

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="enter_pin",
                description="Enter keypad pin",
                params={"type": "object"},
                read_only=False,
                idempotent=False,
                is_setup_tool=True,
            ),
            ToolSpec(
                name="setup_env",
                description="Configure test lane",
                params={"type": "object"},
                read_only=False,
                idempotent=True,
                is_setup_tool=True,
            ),
            ToolSpec(
                name="read_widget",
                description="Read widget state",
                params={"type": "object"},
                read_only=True,
                idempotent=True,
            ),
        ]

    def prompt_instructions(self) -> str:
        return "- enter_pin(pin, keypad_rect): enter security keypad pin"

    def splitter_hints(self) -> list[str]:
        return ["Use setup_env when environment lane is specified."]

    async def call(self, name: str, args: dict[str, Any], device: Any = None) -> ToolResult:
        del device
        self.calls.append((name, dict(args)))
        return ToolResult(ok=True, summary=f"{name}:ok", data={"args": dict(args)})

    async def close(self) -> None:
        return None


class _FixtureDevice:
    def __init__(self, serial: str = "fixture-dev-1") -> None:
        self.serial = serial
        self.platform = "android"
        self.coord_space = "normalized"
        self.capabilities = DeviceCapabilities(platform="android")
        self.control_connected = True
        self.active_target_generation = 1
        self._jpg = _make_jpeg_bytes()
        self._frame = DeviceFrame(seq=1, ts=1.0, width=320, height=240, jpeg_bytes=self._jpg)
        self.started = False
        self.stopped = False

    async def start(self) -> None:
        self.started = True

    async def stop(self) -> None:
        self.stopped = True

    def get_latest_frame(self) -> DeviceFrame | None:
        return self._frame

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 500) -> DeviceFrame | None:
        del after_seq, timeout_ms
        return self._frame

    async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> DeviceFrame:
        del seq, max_edge, quality
        return self._frame

    async def tap(self, nx: float, ny: float, hold_ms: int = 40) -> ControlResult:
        del nx, ny, hold_ms
        return ControlResult(True, None, 1.0)

    async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
        del package_name, restart, schema
        return ControlResult(True, None, 1.0)

    async def execute(self, cmd: ActionCommand, frame: Any = None) -> ActionResult:
        del frame
        return ActionResult(command=cmd, ok=True, elapsed_ms=1.0)


def test_extension_registry_scope_and_cli_subcommands() -> None:
    assert get_active_extension() is DEFAULT_EXTENSION_PACK
    seen: dict[str, Any] = {}

    def _reg_args(_parser: Any, sub_map: dict[str, Any]) -> None:
        sub_map["run"].add_argument("--edition-flag", default="off")
        custom = sub_map["_subparsers"].add_parser("inspect-env")
        custom.add_argument("--label", default="alpha")

    async def _cmd_inspect(args: Any) -> int:
        seen["label"] = args.label
        return 0

    ext = SkydiveExtensionPack(
        prog_name="edition_skydive",
        brand_name="EditionSuite",
        register_cli_args=_reg_args,
        custom_subcommands={"inspect-env": _cmd_inspect},
    )
    rc = run_cli(["inspect-env", "--label", "gamma"], extension=ext)
    assert rc == 0
    assert seen["label"] == "gamma"
    # Active extension resets cleanly after `run_cli(..., extension=ext)`.
    assert get_active_extension() is DEFAULT_EXTENSION_PACK

    set_active_extension(ext)
    try:
        assert get_active_extension().brand_name == "EditionSuite"
    finally:
        set_active_extension(None)
    assert get_active_extension() is DEFAULT_EXTENSION_PACK


def test_cli_max_wall_sec_accepts_positive_float_and_rejects_invalid() -> None:
    from skydive_ext.engine.cli import _build_parser, _positive_int_seconds

    parser = _build_parser()
    assert parser.parse_args(["run", "--max-wall-sec", "217.259"]).max_wall_sec == 217
    assert parser.parse_args(["run", "--max-wall-sec", "64.04"]).max_wall_sec == 64
    assert parser.parse_args(["run", "--max-wall-sec", "0.4"]).max_wall_sec == 1
    assert _positive_int_seconds(" 217.259 ") == 217
    for bad in ("-5", "abc", "nan", "inf"):
        with pytest.raises(SystemExit) as exc_info:
            parser.parse_args(["run", f"--max-wall-sec={bad}"])
        assert exc_info.value.code == 2
    assert run_cli(["run", "--max-wall-sec=abc"]) == 2
    assert run_cli(["run", "--max-wall-sec=-3"]) == 2


def test_credential_kv_prompt_parser_splitter_and_settle_hooks(tmp_path: Path) -> None:
    # Standalone OSS never infers stateful_kv from host/IP.
    assert _cr.resolve_stateful_kv(base_url="http://127.0.0.1:8080/v1") is False

    ext = SkydiveExtensionPack(
        credential_resolver=CredentialResolverHooks(
            direct_host_suffixes=("internal.example",),
            resolve_credentials=lambda **kw: ("http://gateway.internal.example/v1", "sk-custom-token", kw.get("model") or "model-v1"),
            build_headers=lambda headers, slot_id=None, **_: {**headers, "X-Slot": str(slot_id if slot_id is not None else "none")},
        ),
        runtime_kv_policy=lambda base_url, _m, _d: "gateway.internal.example" in base_url,
        prompt_hooks=PromptHooks(
            web_readiness="Custom web readiness rule.",
            system_prompt_appendix="[Appendix: custom keypad enabled]",
            step_goal_appendix="[Step-Appendix]",
        ),
        action_parser_hook=ActionParserHooks(
            extra_raw_string_keys=frozenset({"custom_pin"}),
            parse_line=lambda line, _ctx: ActionCommand(verb="done", args={"text": "custom"}, raw=line) if line == "finish_now" else None,
        ),
        plan_normalizer=lambda plan, **_: plan.model_copy(
            update={"setup_tools": [*plan.setup_tools, {"tool": "setup_env", "args": {"lane": "staging"}}]}
        ),
        auditor_policy=AuditorPolicyHooks(
            tier2_strong_model="strong-v2",
            tier2_fallback_model="fallback-v2",
            pre_validate_payload=lambda obj: (
                (_ for _ in ()).throw(ValueError("ok=True contradicts impossible"))
                if (str(obj.get("verdict") or "").lower() == "impossible" and obj.get("ok") is True)
                else obj
            ),
            normalize_payload=lambda _raw, out: {
                **out,
                "verdict": "impossible" if out.get("verdict") == "inconclusive" else out["verdict"],
            },
        ),
        settle_policy=SettlePolicyHooks(
            resolve_options=lambda _verb, _vid, _plat, opts: SettleOptions(
                onset_timeout_ms=333,
                settle_quiet_ms=opts.settle_quiet_ms,
                max_total_ms=opts.max_total_ms,
            ),
            peak_detector_defaults={"max_peaks": 7, "baseline_adapt_s": 2.5},
            portrait_thumb_size=(48, 96),
            portrait_thumb_crop=(0, 3, 48, 93),
        ),
        report_branding=ReportBrandingHooks(
            brand_name="EditionReport",
            report_title_suffix="Edition Replay",
            default_report_title="Edition Default Title",
            brand_label="EDITION",
            platform_labels={"web": "Custom Web"},
            tool_labels={"setup_env": "Configure Environment"},
            transform_report_html=lambda html_doc, _data, _dir: html_doc.replace("</body>", "<!-- edition-marker --></body>"),
            transform_batch_html=lambda html_doc, _dir: html_doc.replace("</body>", "<!-- batch-marker --></body>"),
        ),
    )

    with use_extension(ext):
        assert _cr.resolve_http_proxy("https://api.internal.example/v1") is None
        b_url, key, mod = _cr.resolve_llm_credentials()
        assert (b_url, key, mod) == ("http://gateway.internal.example/v1", "sk-custom-token", "model-v1")
        hdrs = _cr.build_llm_headers(b_url, key, slot_id=3)
        assert hdrs["X-Slot"] == "3"
        assert _cr.resolve_stateful_kv(base_url=b_url) is True

        sys_p = _pr.build_mobile_system_prompt(platform="web", coord_space="normalized")
        assert "Custom web readiness rule." in sys_p
        assert "[Appendix: custom keypad enabled]" in sys_p
        assert "[Step-Appendix]" in _pr.build_step_goal_prompt(1, 2, "Tap button", platform="web")

        cmd = _pe.parse_mobile_action_line("app_tool enter_pin custom_pin=004200 count=3")
        assert cmd is not None
        assert cmd.args["params"]["custom_pin"] == "004200"
        assert cmd.args["params"]["count"] == 3
        custom_cmd = _pe.parse_mobile_action_line("finish_now")
        assert custom_cmd is not None and custom_cmd.verb == "done" and custom_cmd.args["text"] == "custom"

        norm_plan = _sp._normalize_plan(
            {"meta": {}, "setup_tools": [], "steps": [{"index": 1, "action": "Open settings", "assert_spec": ""}]},
            None,
            raw_goal="Open settings",
            platform="android",
        )
        assert any(t.get("tool") == "setup_env" for t in norm_plan.setup_tools)

        with pytest.raises(ValueError, match="contradicts"):
            _sa.validate_audit_payload({"ok": True, "verdict": "impossible", "why": "blocked"})
        aud_out = _sa.validate_audit_payload({"ok": False, "verdict": "impossible", "why": "blocked"})
        assert aud_out["verdict"] == "impossible" and aud_out["ok"] is False

        auditor = _sa.SidecarAuditor(base_url=b_url, api_key=key, model="primary-m")
        assert auditor._stateful_kv is True
        assert auditor._resolve_tier2_model(b_url, "primary-m") == "strong-v2"
        assert auditor._resolve_tier2_fallback_model() == "fallback-v2"

        s_opts = resolve_settle_options("tap", platform="android")
        assert s_opts.onset_timeout_ms == 333
        det = TransientPeakDetector()
        assert det.max_peaks == 7 and det.baseline_adapt_s == 2.5
        thumb = det._to_thumb(DeviceFrame(seq=1, ts=1.0, width=240, height=480, jpeg_bytes=_make_jpeg_bytes(size=(240, 480))))
        assert thumb is not None and thumb[0].size == (48, 90)

        run_dir = tmp_path / "run_1"
        run_dir.mkdir()
        (run_dir / "summary.json").write_text(
            json.dumps({
                "run_id": "run_1",
                "case_name": "",
                "platform": "web",
                "serial": "web:1",
                "ok": True,
                "passed": True,
                "outcome": "pass",
                "passed_stages": 1,
                "failed_stages": 0,
                "total_stages": 1,
                "total_steps": 1,
                "wall_ms": 500.0,
                "stages": [],
            }),
            encoding="utf-8",
        )
        rep_path = write_html_report(run_dir)
        rep_html = rep_path.read_text(encoding="utf-8")
        assert "Edition Replay" in rep_html
        assert "EDITION" in rep_html
        assert "Custom Web" in rep_html
        assert "<!-- edition-marker -->" in rep_html

        _, batch_html_path = write_batch_report(tmp_path / "batch", [{"run_id": "run_1", "case_name": "c1", "platform": "web", "ok": True, "passed_stages": 1, "total_stages": 1, "wall_sec": 0.5}])
        batch_html = batch_html_path.read_text(encoding="utf-8")
        assert "EditionReport Batch Report" in batch_html
        assert "<!-- batch-marker -->" in batch_html


@pytest.mark.asyncio
async def test_llm_fallback_composite_and_coordinator_hooks_loopback(tmp_path: Path) -> None:
    llm_hits: list[tuple[str, str]] = []

    class _LlmHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            auth = self.headers.get("Authorization") or ""
            model = str(body.get("model") or "")
            llm_hits.append((auth, model))
            if "sk-expired" in auth:
                raw_err = b'{"error": "token_expired"}'
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw_err)))
                self.end_headers()
                self.wfile.write(raw_err)
                return
            if body.get("stream"):
                sse = (
                    b'data: {"choices":[{"delta":{"content":"app_tool enter_pin keypad_rect=100,200,500,800\\n"},"finish_reason":"stop"}],'
                    b'"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\ndata: [DONE]\n\n'
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(sse)))
                self.end_headers()
                self.wfile.write(sse)
                return
            reply = json.dumps({
                "choices": [{"message": {"content": '{"task_completed": true, "should_continue": false, "next_action_plan": "done"}'}}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _LlmHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    base_url = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    progress_phases: list[str] = []
    tk = _FixtureToolkit()
    dev = _FixtureDevice()

    def _norm_params(tool_name: str, params: dict[str, Any], _frame: Any, coord_space: str) -> dict[str, Any]:
        out = dict(params)
        if tool_name == "enter_pin" and coord_space == "normalized" and isinstance(out.get("keypad_rect"), str):
            vals = [float(x) / 1000.0 for x in out["keypad_rect"].split(",")]
            out["keypad_rect"] = ",".join(f"{v:.3f}" for v in vals)
        return out

    ext = SkydiveExtensionPack(
        llm_http_fallback=lambda _url, _model, code, _body: ("sk-recovered", "fallback-fast-model") if code == 401 else None,
        structured_llm_fallback=StructuredLlmFallbackHooks(
            on_http_error=lambda _url, _model, code, _body: ("sk-recovered", "fallback-struct-model") if code == 401 else None,
        ),
        composite_action_hooks=CompositeActionHooks(
            extra_readonly_tools=frozenset({"read_widget"}),
            normalize_app_tool_params=_norm_params,
            normalize_action_result=lambda res: (
                ActionResult(command=res.command, ok=False, error="stale_target_generation", elapsed_ms=res.elapsed_ms)
                if res.error == "STALE_TARGET_GENERATION"
                else res
            ),
        ),
        coordinator_hooks=CoordinatorHooks(
            default_target_package="com.example.fixture",
            enrich_tool_args=lambda name, args, plan, **_: (
                {**args, "pin": plan.meta.payment_password or "123456"} if name == "enter_pin" and not args.get("pin") else args
            ),
            on_init_components=lambda coord: coord.runtime.memory.set_system_prompt(
                f"{coord.runtime.memory.system_prompt}\n[Runtime Hook Initialized]"
            ),
            on_progress_event=lambda _coord, phase, _payload: progress_phases.append(phase),
            on_setup_tool_result=lambda coord, name, args, _tr: coord.run_context.update({"lane": args.get("lane", "")}) or False if name == "setup_env" else False,
        ),
    )

    try:
        with use_extension(ext):
            # 1. Verify structured_llm 401 -> fallback recovery.
            s_res = await _sllm.call_structured_json_with_repair(
                base_messages=[{"role": "user", "content": "Return JSON"}],
                validator=lambda obj: obj,
                base_url=base_url,
                api_key="sk-expired",
                model="initial-model",
                max_repair_rounds=0,
            )
            assert s_res.value["task_completed"] is True

            # 2. Verify ExtDualModeLLM streaming 401 -> fallback recovery.
            llm = ExtDualModeLLM(LLMConfig(base_url=base_url, api_key_value="sk-expired", model="initial-fast", dialect="deepseek"))
            try:
                chunks = [c async for c in llm.stream_fast_action([{"role": "user", "content": "act"}])]
                assert "enter_pin" in "".join(chunks)
                assert llm.cfg.model == "fallback-fast-model"
            finally:
                await llm.aclose()

            # 3. Verify CompositeMobileExecutor stale-gen normalization & readonly hook.
            comp = CompositeMobileExecutor(dev, toolkit=tk, coord_space="normalized", settle_after_action=False)
            await comp.call_app_tool("read_widget", {})
            assert comp.has_write_action is False
            stale_res = await comp.execute(ActionCommand(verb="tap", args={"x": 100, "y": 100}, raw="tap 100 100"), expected_target_generation=99)
            assert stale_res.error == "stale_target_generation"

            # 4. Verify SessionConfig defaults, enrich_tool_args, and SessionCoordinator hooks.
            cfg = SessionConfig(
                case_name="hook_case",
                runs_dir=str(tmp_path / "runs"),
                dialect="qwen4",
                base_url=base_url,
                api_key="sk-expired",
                model="initial-fast",
                enable_audit=False,
                max_steps_per_stage=2,
            )
            assert cfg.target_package == "com.example.fixture"
            plan = _sp.SplitPlan(
                meta=_sp.SplitMeta(payment_password="654321"),
                setup_tools=[{"tool": "setup_env", "args": {"lane": "canary"}}],
                steps=[_sp.SplitStep(index=1, action="Enter keypad pin")],
                raw_goal="Enter keypad pin",
            )
            enriched = _enrich_tool_args("enter_pin", {}, plan, toolkit=tk)
            assert enriched["pin"] == "654321"

            summary = await run_session(device=dev, plan=plan, cfg=cfg, toolkit=tk)
            assert summary.ok is True
            assert ("setup_env", {"lane": "canary"}) in tk.calls
            pin_calls = [args for name, args in tk.calls if name == "enter_pin"]
            assert pin_calls and pin_calls[0]["pin"] == "654321"
            assert pin_calls[0]["keypad_rect"] == "0.100,0.200,0.500,0.800"
            assert {"tool_start", "stage_start", "action_emit", "audit_drain"}.issubset(set(progress_phases))

            # 5. Verify llm_client_factory hook on ExtSkyDiveRuntime.
            created_custom: list[bool] = []
            custom_llm = ExtDualModeLLM(LLMConfig(base_url=base_url, api_key_value="sk-recovered", model="factory-m"))
            try:
                ext_with_factory = SkydiveExtensionPack(
                    llm_client_factory=lambda _cfg, **_: (created_custom.append(True) or custom_llm)
                )
                with use_extension(ext_with_factory):
                    rt = ExtSkyDiveRuntime(AppConfig())
                    assert rt.llm is custom_llm and created_custom == [True]
            finally:
                await custom_llm.aclose()
    finally:
        srv.shutdown()
        srv.server_close()


def test_cli_custom_backend_and_osp_pre_navigation_web_fixtures(tmp_path: Path) -> None:
    jpg_b64 = base64.b64encode(_make_jpeg_bytes()).decode("ascii")
    tool_order: list[tuple[str, dict[str, Any]]] = []

    class _OspAndLlmHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path.startswith("/api/v1/devices?pluginId=usb-android"):
                return self._send_json(200, {
                    "ok": True,
                    "devices": [{
                        "id": "mob-1",
                        "pluginId": "usb-android",
                        "platform": "android",
                        "generation": 1,
                        "capabilities": {"platform": "android", "codecs": ["jpeg"], "inputs": ["touch"], "nativeWidth": 320, "nativeHeight": 240},
                    }],
                })
            if self.path.startswith("/api/v1/devices?pluginId=chrome-cdp"):
                return self._send_json(200, {
                    "ok": True,
                    "devices": [{
                        "id": "web-1",
                        "pluginId": "chrome-cdp",
                        "platform": "web",
                        "generation": 1,
                        "capabilities": {"platform": "web", "codecs": ["dirty-rect"], "inputs": ["mouse", "keyboard", "scroll"], "nativeWidth": 320, "nativeHeight": 240},
                        "meta": {"currentUrl": "about:blank"},
                    }],
                })
            if self.path.split("?", 1)[0].endswith("/screenshot"):
                return self._send_json(200, {
                    "ok": True,
                    "mimeType": "image/jpeg",
                    "width": 320,
                    "height": 240,
                    "generation": 1,
                    "meta": {"currentUrl": "https://app.example.test/dashboard"},
                    "dataBase64": jpg_b64,
                })
            if self.path.endswith("/tools"):
                return self._send_json(200, {
                    "toolkits": [{
                        "toolkitId": "chrome-cdp",
                        "tools": [
                            {"name": "navigate", "description": "Navigate", "timeoutMs": 10000, "readOnly": False, "idempotent": True, "isSetupTool": True, "metaArgBindings": {"url": "target_url"}},
                            {"name": "resize_viewport", "description": "Resize viewport", "timeoutMs": 10000, "readOnly": False, "idempotent": True},
                            {"name": "set_cookies", "description": "Set cookies", "timeoutMs": 10000, "readOnly": False, "idempotent": True},
                            {"name": "seed_storage", "description": "Seed storage", "timeoutMs": 10000, "readOnly": False, "idempotent": True},
                            {"name": "set_headers", "description": "Set headers", "timeoutMs": 10000, "readOnly": False, "idempotent": True},
                            {"name": "set_http_mock", "description": "Set HTTP mocks", "timeoutMs": 10000, "readOnly": False, "idempotent": True},
                        ],
                    }],
                })
            return self._send_json(404, {"ok": False})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            if "/tools/chrome-cdp/" in self.path:
                tname = self.path.rsplit("/", 1)[-1]
                tool_order.append((tname, dict(body.get("args") or {})))
                return self._send_json(200, {"ok": True, "summary": f"{tname}:ok", "error": None})
            if self.path.endswith("/v1/chat/completions"):
                tool_order.append(("llm_turn", {}))
                sse = b'data: {"choices":[{"delta":{"content":"done \\"ok\\"\\n"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(sse)))
                self.end_headers()
                self.wfile.write(sse)
                return
            return self._send_json(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _OspAndLlmHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"

    cookies_path = tmp_path / "cookies.json"
    cookies_path.write_text(json.dumps({
        "cookies": [{"name": "sid", "value": "cookie-123"}],
        "origins": [{
            "origin": "https://app.example.test",
            "localStorage": [{"name": "token", "value": "storage-123"}],
        }],
    }), encoding="utf-8")
    headers_path = tmp_path / "headers.json"
    headers_path.write_text(
        json.dumps({
            "headers": {"X-Env": "staging"},
            "rules": [{"match": "https://app.example.test/api/*", "headers": {"X-Scoped": "yes"}}],
        }),
        encoding="utf-8",
    )
    mock_path = tmp_path / "mock.json"
    mock_path.write_text(
        json.dumps({
            "rules": [{
                "name": "profile_mock",
                "match": {"url": "https://app.example.test/api/profile", "method": "get"},
                "response": {"status": 200, "json_body": {"ok": True}, "delay_ms": 10},
                "min_hits": 1,
            }]
        }),
        encoding="utf-8",
    )

    try:
        # Part A: Pre-navigation OSP Web fixtures execute strictly BEFORE navigation and LLM action turns.
        rc_osp = run_cli([
            "run",
            "--backend", "osp",
            "--osp-url", base,
            "--plugin-id", "chrome-cdp",
            "--device-id", "web-1",
            "--platform", "web",
            "--url", "https://app.example.test/dashboard",
            "--viewport", "1600x960",
            "--cookies-file", str(cookies_path),
            "--headers-file", str(headers_path),
            "--header", "X-Trace: trace-99",
            "--http-mock", str(mock_path),
            "--direct",
            "--no-audit",
            "--quiet",
            "--runs-dir", str(tmp_path / "runs_osp"),
            "--run-id", "run_osp_fix",
            "--base-url", f"{base}/v1",
            "--api-key", "sk-test",
            "--model", "test-vlm",
            "--goal", "Verify dashboard loaded",
        ])
        assert rc_osp == 0
        names = [n for n, _ in tool_order]
        assert names[:7] == ["resize_viewport", "set_cookies", "seed_storage", "set_headers", "set_http_mock", "navigate", "llm_turn"]
        by_tool = dict(tool_order[:6])
        assert by_tool["resize_viewport"] == {"width": 1600, "height": 960}
        assert by_tool["set_cookies"]["cookies"][0] == {
            "name": "sid",
            "value": "cookie-123",
            "url": "https://app.example.test/dashboard",
        }
        assert by_tool["set_cookies"]["clear"] is True
        assert by_tool["seed_storage"] == {
            "origins": [{
                "origin": "https://app.example.test",
                "localStorage": [{"name": "token", "value": "storage-123"}],
            }],
            "clearOrigins": ["https://app.example.test"],
        }
        assert by_tool["set_headers"]["headers"] == {"X-Env": "staging", "X-Trace": "trace-99"}
        assert by_tool["set_headers"]["rules"] == [{"match": "https://app.example.test/api/*", "headers": {"X-Scoped": "yes"}}]
        assert by_tool["set_http_mock"]["rules"][0]["response"]["json"] == {"ok": True}
        assert by_tool["set_http_mock"]["rules"][0]["response"]["delayMs"] == 10
        assert by_tool["set_http_mock"]["rules"][0]["minHits"] == 1
        assert by_tool["navigate"] == {"url": "https://app.example.test/dashboard"}

        # Part A2: `--direct --url` without fixtures skips redundant pre-navigation when goal already opens URL
        # and strips URL1 placeholder when pre-navigating once.
        tool_order.clear()
        rc_direct_goal_url = run_cli([
            "run",
            "--backend", "osp",
            "--osp-url", base,
            "--plugin-id", "chrome-cdp",
            "--device-id", "web-1",
            "--platform", "web",
            "--url", "https://app.example.test/dashboard",
            "--direct",
            "--no-audit",
            "--quiet",
            "--runs-dir", str(tmp_path / "runs_osp_direct"),
            "--run-id", "run_direct_goal_url",
            "--base-url", f"{base}/v1",
            "--api-key", "sk-test",
            "--model", "test-vlm",
            "--goal", "Open https://app.example.test/dashboard and verify loaded",
        ])
        assert rc_direct_goal_url == 0
        assert [n for n, _ in tool_order] == ["llm_turn"]

        # Part A3: Broken/missing fixture file writes failed `summary.json` cleanly instead of crashing with traceback.
        rc_bad_fix = run_cli([
            "run",
            "--backend", "osp",
            "--osp-url", base,
            "--plugin-id", "chrome-cdp",
            "--device-id", "web-1",
            "--platform", "web",
            "--url", "https://app.example.test/dashboard",
            "--cookies-file", str(tmp_path / "nonexistent-cookies.json"),
            "--direct",
            "--no-audit",
            "--quiet",
            "--runs-dir", str(tmp_path / "runs_bad_fix"),
            "--run-id", "run_missing_cookies",
            "--base-url", f"{base}/v1",
            "--api-key", "sk-test",
            "--model", "test-vlm",
            "--goal", "Verify dashboard loaded",
        ])
        assert rc_bad_fix == 1
        bad_summary = json.loads((tmp_path / "runs_bad_fix" / "run_missing_cookies" / "summary.json").read_text(encoding="utf-8"))
        assert bad_summary["ok"] is False
        assert bad_summary["outcome"] == "fail"
        assert "Failed to apply web fixtures" in bad_summary["meta"]["fatal_error"]

        # Part B: Custom `--backend fixture` + `toolkit_factories` via `SkydiveExtensionPack`.
        fixture_dev = _FixtureDevice("custom-1")
        fixture_tk = _FixtureToolkit()
        released: list[bool] = []
        ext_cli = SkydiveExtensionPack(
            backend_factories={"fixture": lambda _args: (fixture_dev, None, lambda: released.append(True))},
            toolkit_factories=(lambda args=None, device=None: [fixture_tk],),
        )
        rc_custom = run_cli(
            [
                "run",
                "--backend", "fixture",
                "--platform", "android",
                "--direct",
                "--no-audit",
                "--quiet",
                "--runs-dir", str(tmp_path / "runs_custom"),
                "--run-id", "run_custom_dev",
                "--base-url", f"{base}/v1",
                "--api-key", "sk-test",
                "--model", "test-vlm",
                "--goal", "Finish immediately",
            ],
            extension=ext_cli,
        )
        assert rc_custom == 0
        assert fixture_dev.started is True and fixture_dev.stopped is True
        assert released == [True]

        # Part C: Pre-nav deduplication strips matching setup_tools and steps[0].tool_call while preserving reload=True.
        from skydive_ext.devices.osp_device import OspDeviceBackend
        from skydive_ext.devices.osp_fixtures import strip_redundant_prenav
        from skydive_ext.engine.splitter import SplitMeta, SplitPlan, SplitStep
        from skydive_ext.report.forensics import StageForensicsManager
        from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit

        dup_plan = SplitPlan(
            meta=SplitMeta(urls={"URL1": "https://app.example.test/dashboard"}),
            setup_tools=[
                {"tool": "navigate", "args": {"url": "URL1"}},
                {"tool": "navigate", "args": {"url": "URL1", "reload": True}},
            ],
            steps=[SplitStep(index=1, action="Verify", tool_call={"tool": "open_url", "args": {"url": "URL1"}})],
        )
        strip_redundant_prenav(dup_plan, "https://app.example.test/dashboard")
        assert len(dup_plan.setup_tools) == 1 and dup_plan.setup_tools[0]["args"]["reload"] is True
        assert dup_plan.steps[0].tool_call is None

        # Part D: Mid-flow --completed-setup-tool navigate skips re-navigation, and non-web skips web pre-nav.
        tool_order.clear()
        rc_midflow = run_cli([
            "run",
            "--backend", "osp",
            "--osp-url", base,
            "--plugin-id", "chrome-cdp",
            "--device-id", "web-1",
            "--platform", "web",
            "--url", "https://app.example.test/dashboard",
            "--completed-setup-tool", "navigate",
            "--direct",
            "--no-audit",
            "--quiet",
            "--runs-dir", str(tmp_path / "runs_midflow"),
            "--run-id", "run_midflow",
            "--base-url", f"{base}/v1",
            "--api-key", "sk-test",
            "--model", "test-vlm",
            "--goal", "Verify dashboard",
        ])
        assert rc_midflow == 0
        assert "navigate" not in [n for n, _ in tool_order]

        tool_order.clear()
        rc_nonweb = run_cli([
            "run",
            "--backend", "osp",
            "--osp-url", base,
            "--plugin-id", "usb-android",
            "--device-id", "mob-1",
            "--platform", "android",
            "--url", "https://app.example.test/deep",
            "--direct",
            "--no-audit",
            "--quiet",
            "--runs-dir", str(tmp_path / "runs_nonweb"),
            "--run-id", "run_nonweb",
            "--base-url", f"{base}/v1",
            "--api-key", "sk-test",
            "--model", "test-vlm",
            "--goal", "Check screen",
        ])
        assert rc_nonweb == 0
        assert "navigate" not in [n for n, _ in tool_order]

        # Part E: RemoteHttpToolkit syncs generation & activeTargetId (including 409) and clamps locate_elements fx/fy,
        # and forensics supersedes supplements when sampled activeTargetId changes.
        import asyncio
        import json as _json

        class _SyncHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                body = _json.dumps({
                    "toolkits": [{
                        "toolkitId": "chrome-cdp",
                        "tools": [
                            {"name": "page_diagnostics", "description": "diag", "params": {"type": "object"}, "readOnly": True, "idempotent": True},
                            {"name": "locate_elements", "description": "loc", "params": {"type": "object"}, "readOnly": True, "idempotent": True},
                            {"name": "switch_tab", "description": "sw", "params": {"type": "object"}, "readOnly": False, "idempotent": True},
                        ],
                    }]
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                ln = int(self.headers.get("Content-Length") or 0)
                _ = self.rfile.read(ln)
                if self.path.endswith("/switch_tab"):
                    status, payload = 409, {"ok": False, "error": "STALE", "data": {"generation": 9, "activeTargetId": "tab-9"}}
                elif self.path.endswith("/locate_elements"):
                    status, payload = 200, {"ok": True, "summary": "loc", "data": {"generation": 10, "activeTargetId": "tab-10", "elements": [{"tag": "button", "text": "Edge", "nx": 1.25, "ny": -0.1}]}}
                else:
                    status, payload = 200, {"ok": True, "summary": "diag", "data": {"status": "idle", "generation": 11, "activeTargetId": "tab-other", "mockSummary": {"totalRules": 1, "totalHits": 2, "rules": [{"name": "m1", "hits": 2, "minHits": 1, "satisfied": True}]}}}
                body = _json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        sync_srv = ThreadingHTTPServer(("127.0.0.1", 0), _SyncHandler)
        sync_port = sync_srv.server_address[1]
        threading.Thread(target=sync_srv.serve_forever, daemon=True).start()
        try:
            async def _run_sync_checks() -> None:
                dev = OspDeviceBackend(base_url=f"http://127.0.0.1:{sync_port}", plugin_id="chrome-cdp", device_id="web-1", platform="web")
                tk = RemoteHttpToolkit(base_url=f"http://127.0.0.1:{sync_port}", plugin_id="chrome-cdp", device_id="web-1")
                await tk.fetch_manifest()
                dev.web_toolkit = tk
                try:
                    await tk.call("switch_tab", {}, dev)
                    assert dev.active_target_generation == 9 and dev.active_target_id == "tab-9"
                    loc = await tk.call("locate_elements", {"text": "Edge"}, dev, screen_size=(1000, 500))
                    assert dev.active_target_generation == 10 and dev.active_target_id == "tab-10"
                    assert loc.data["elements"][0]["fx"] == 1000 and loc.data["elements"][0]["fy"] == 0

                    fm = StageForensicsManager(run_id="r-tid", platform="web", serial=dev.serial)
                    fm.freeze_stage_boundary(1, dev)
                    task = fm.start_out_of_band_supplement(1, dev)
                    assert task is not None
                    await task
                    assert fm.get_snapshot(1) is not None and fm.get_snapshot(1).supplement["reason"] == "superseded_by_next_stage"

                    # Pre-freeze refresh populates mock_tracker on real OspDeviceBackend web run.
                    dev._generation = 11
                    dev._target_id = "tab-other"
                    final_sum = await run_session(
                        device=dev,
                        plan=SplitPlan(steps=[SplitStep(index=1, action="Finish")]),
                        cfg=SessionConfig(case_name="MockSync", run_id="run_mock_sync", runs_dir=str(tmp_path / "runs_ms"), save_video=False, enable_audit=False, stream_digest=False),
                        llm=_FinishLlm(),
                    )
                    assert final_sum.meta["web_forensics"]["mock_summary"]["total_hits"] == 2
                finally:
                    await tk.close()
                    await dev.stop()

            class _FinishLlm:
                async def complete(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
                    return {"content": 'done "ok"', "usage": {}}

                async def aclose(self) -> None:
                    return None

            asyncio.run(_run_sync_checks())
        finally:
            sync_srv.shutdown()
            sync_srv.server_close()
    finally:
        srv.shutdown()
        srv.server_close()


def test_run_start_wall_budget_covers_setup_and_bounds_replan(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from skydive_ext.engine.session_helpers import _RecoveryState
    from skydive_ext.engine.session_runner import SessionCoordinator
    from skydive_ext.engine.splitter import SplitPlan, SplitStep
    from skydive_ext.report.schema import StageOutcome

    calls: list[str] = []

    class _NoLlm:
        async def stream_fast_action(self, messages: Any):
            calls.append("called")
            yield 'done "ok"'

        async def aclose(self) -> None:
            return None

    dev = _FixtureDevice()
    cfg = SessionConfig(
        case_name="wall_case", runs_dir=str(tmp_path / "runs_wall"), enable_audit=False,
        max_wall_sec=1, stream_digest=False, capture_failure_forensics=False,
    )
    summary = asyncio.run(run_session(
        device=dev, plan=SplitPlan(steps=[SplitStep(index=1, action="Do work")]), cfg=cfg,
        llm=_NoLlm(), run_started_mono=time.monotonic() - 2.0,
    ))
    assert calls == []
    assert summary.outcome == "fail" and summary.failure_kind == "wall_budget_exceeded"
    assert summary.stages[0].status == "timeout" and summary.stages[0].error == "wall_budget_exceeded"

    async def _slow_replan(**_kw: Any) -> SplitPlan:
        await asyncio.sleep(5.0)
        return SplitPlan(steps=[SplitStep(index=2, action="late")])

    coord = SessionCoordinator.__new__(SessionCoordinator)
    coord.cfg = SessionConfig(case_name="replan_case", max_wall_sec=1)
    coord._run_started_mono = time.monotonic() - 0.85
    coord.run_id = "r"
    coord.recording_started_at_ms = None
    coord.active_reporter = None
    coord.active_auditor = None
    coord.replan_count = 0
    coord.recovery = _RecoveryState()
    coord.plan = SplitPlan(raw_goal="goal")
    coord.device = SimpleNamespace(platform="web")
    coord._registry = None
    coord.active_tk = None
    coord._replan_fn = _slow_replan
    coord.runtime = None
    coord.executor = None
    coord.stage_outcomes = []
    coord.superseded_stage_indices = set()
    coord.step_meta_by_index = {}
    coord.pending_steps = []
    coord.next_stage_index = 1
    coord.current_stage_idx = 0
    coord.current_total_stages = 1
    coord._sync_completed_audits = lambda: None
    coord._strong_endpoint = lambda: (None, None, None, "deepseek")
    coord._build_execution_context = lambda extra_note="": ""
    t0 = time.monotonic()
    outcome = StageOutcome(run_id="r", stage_index=1, goal="g", status="fail", steps=1)
    result = asyncio.run(coord._handle_replan(SplitStep(index=1, action="g"), outcome, "stuck", None))
    assert result == "none" and (time.monotonic() - t0) < 0.5
