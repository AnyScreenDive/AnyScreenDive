"""Pure + loopback tests for Anthropic/OpenAI/Ollama adapters, ffmpeg fallback, language mirroring, and report security."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from skydive_agent.config import LLMConfig

from skydive_ext.devices.h264_decoder import FrameRingBuffer, H264StreamDecoder
from skydive_ext.devices.osp_device import build_device_ws_url
from skydive_ext.devices.video_recorder import StreamVideoRecorder
from skydive_ext.engine import structured_llm as _sllm
from skydive_ext.engine.credentials import (
    build_llm_headers,
    has_cjk,
    normalize_llm_base_url,
    resolve_llm_credentials,
)
from skydive_ext.engine.cross_stage_ledger import CrossStageLedger
from skydive_ext.engine.llm_hooks import ExtDualModeLLM
from skydive_ext.engine.roi_review import build_roi_prompt_hint
from skydive_ext.engine.session_helpers import SessionConfig, make_run_dir
from skydive_ext.engine.structured_llm import (
    build_reasoning_payload_fields,
    build_repair_feedback,
    call_structured_json_with_repair,
    token_limit_key,
)
from skydive_ext.report.run_loader import atomic_write_text
from skydive_ext.report.unified_html_report import (
    _safe_embed_json,
    _safe_href,
    render_unified_html_report,
)


def test_anthropic_messages_loopback_structured_and_streaming() -> None:
    seen: list[dict[str, Any]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            seen.append({
                "path": self.path,
                "x-api-key": self.headers.get("x-api-key"),
                "authorization": self.headers.get("Authorization"),
                "anthropic-version": self.headers.get("anthropic-version"),
                "body": body,
            })
            if body.get("stream"):
                events = (
                    b'data: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4}}}\n\n'
                    b'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"done \\"ok\\""}}\n\n'
                    b'data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n'
                    b'data: {"type":"message_stop"}\n\n'
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(events)))
                self.end_headers()
                self.wfile.write(events)
                return
            raw = json.dumps({
                "content": [{"type": "text", "text": '{"ok": true}'}],
                "usage": {"input_tokens": 10, "output_tokens": 5},
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        async def _run() -> None:
            res = await call_structured_json_with_repair(
                base_messages=[
                    {"role": "system", "content": "sys"},
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": "check"},
                            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAAA"}},
                        ],
                    },
                ],
                validator=lambda obj: obj,
                base_url=base,
                api_key="anth-test-key",
                model="claude-sonnet-4-5",
                provider="anthropic",
                max_repair_rounds=0,
            )
            assert res.value == {"ok": True}
            assert res.usage["prompt_tokens"] == 10 and res.usage["completion_tokens"] == 5

            llm = ExtDualModeLLM(
                LLMConfig(base_url=base, api_key_value="anth-test-key", model="claude-sonnet-4-5"),
                provider="anthropic",
            )
            try:
                chunks = [c async for c in llm.stream_fast_action([{"role": "system", "content": "s"}, {"role": "user", "content": "go"}])]
                assert "".join(chunks) == 'done "ok"'
                assert llm.last_usage["prompt_tokens"] == 12
                assert llm.last_usage["completion_tokens"] == 3
                assert llm.last_usage["cached_tokens"] == 4
            finally:
                await llm.aclose()

        asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()

    assert len(seen) == 2
    for req in seen:
        assert req["path"] == "/v1/messages"
        assert req["x-api-key"] == "anth-test-key"
        assert req["authorization"] is None
        assert req["anthropic-version"] == "2023-06-01"
        assert "system" in req["body"]
        assert "response_format" not in req["body"]
    img_block = seen[0]["body"]["messages"][0]["content"][1]
    assert img_block == {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": "AAAA"}}


def test_reasoning_payload_across_five_model_families_and_ollama() -> None:
    gpt4o = build_reasoning_payload_fields(
        base_url="https://api.openai.com/v1", model="gpt-4o", dialect="deepseek",
        provider="openai-compatible",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert "reasoning_effort" not in gpt4o and "thinking" not in gpt4o and gpt4o["max_completion_tokens"] == 1024

    o3_qwen = build_reasoning_payload_fields(
        base_url="https://api.openai.com/v1", model="o3-mini", dialect="qwen4",
        provider="openai-compatible",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert "max_completion_tokens" in o3_qwen and "chat_template_kwargs" not in o3_qwen and "temperature" not in o3_qwen

    ds_by_prov = build_reasoning_payload_fields(
        base_url="https://proxy.example.org/v1", model="custom-model", dialect="",
        provider="deepseek",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert ds_by_prov["thinking"] == {"type": "enabled"} and ds_by_prov["reasoning_effort"] == "low"

    ds_by_url = build_reasoning_payload_fields(
        base_url="https://api.deepseek.com/v1", model="custom-model", dialect="",
        provider="openai-compatible",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert ds_by_url["thinking"] == {"type": "enabled"}

    gpt41 = build_reasoning_payload_fields(
        base_url="https://api.openai.com/v1", model="gpt-4.1", dialect="",
        attempt=1, initial_reasoning="medium", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert "reasoning_effort" not in gpt41 and "thinking" not in gpt41

    o3 = build_reasoning_payload_fields(
        base_url="https://api.openai.com/v1", model="o3-mini", dialect="",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert "max_completion_tokens" in o3 and "temperature" not in o3 and "thinking" not in o3

    ds = build_reasoning_payload_fields(
        base_url="https://api.deepseek.com/v1", model="deepseek-chat", dialect="deepseek",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert ds["thinking"] == {"type": "enabled"} and ds["reasoning_effort"] == "low"

    qwen = build_reasoning_payload_fields(
        base_url="https://api.example.org/v1", model="qwen4", dialect="qwen4",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024,
    )
    assert qwen["chat_template_kwargs"] == {"enable_thinking": True}

    gem = build_reasoning_payload_fields(
        base_url="https://generativelanguage.googleapis.com/v1", model="gemini-2.5-pro", dialect="",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024, enable_thinking_flag=True,
    )
    assert "thinking" not in gem and gem["max_tokens"] >= 8192

    llm_o3 = ExtDualModeLLM(LLMConfig(base_url="https://api.openai.com/v1", api_key_value="k", model="gpt-5"))
    fast_p = llm_o3.build_fast_action_payload([{"role": "user", "content": "hi"}])
    refl_p = llm_o3.build_low_reflect_payload([{"role": "user", "content": "hi"}])
    assert "max_completion_tokens" in fast_p and "temperature" not in fast_p
    assert "max_completion_tokens" in refl_p and "temperature" not in refl_p
    asyncio.run(llm_o3.aclose())

    assert normalize_llm_base_url("http://ollama.lan:11434", "ollama") == "http://ollama.lan:11434/v1"
    base, key, _ = resolve_llm_credentials(base_url="http://ollama.lan:11434", api_key="", provider="ollama", require_key=True)
    assert base == "http://ollama.lan:11434/v1" and key == ""
    assert build_llm_headers("https://api.anthropic.com", "k", provider="anthropic")["x-api-key"] == "k"


def test_token_limit_key_matches_upstream_endpoint_policy() -> None:
    official, proxy = "https://api.openai.com/v1", "https://proxy.example/api.openai.com/v1"
    assert token_limit_key(official) == "max_completion_tokens"
    assert token_limit_key(proxy) == "max_tokens"

    proxy_o3 = build_reasoning_payload_fields(
        base_url=proxy, model="o3-mini", dialect="", provider="openai-compatible",
        attempt=0, initial_reasoning="low", initial_max_tokens=1024,
    )
    assert proxy_o3.get("max_tokens") == 6144 and "max_completion_tokens" not in proxy_o3

    official_gpt4o = build_reasoning_payload_fields(
        base_url=official, model="gpt-4o", dialect="", provider="openai-compatible",
        attempt=0, initial_reasoning="none", initial_max_tokens=1024,
    )
    assert official_gpt4o.get("max_completion_tokens") == 1024 and "max_tokens" not in official_gpt4o

    for base_url, model in ((official, "gpt-5"), (official, "gpt-4o"), (proxy, "gpt-5"), (proxy, "deepseek-chat")):
        llm = ExtDualModeLLM(LLMConfig(base_url=base_url, api_key_value="k", model=model, dialect="deepseek"))
        try:
            key = llm._token_limit_key()
            fast = llm.build_fast_action_payload([{"role": "user", "content": "hi"}])
            reflect = llm.build_low_reflect_payload([{"role": "user", "content": "hi"}])
            assert key == ("max_completion_tokens" if base_url == official else "max_tokens")
            for payload in (fast, reflect):
                assert key in payload
                assert ("max_tokens" in payload) != ("max_completion_tokens" in payload)
        finally:
            asyncio.run(llm.aclose())


def test_ext_llm_verify_reflection_and_prefill_never_send_dual_token_keys() -> None:
    requests: list[dict[str, Any]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_GET(self) -> None:
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            requests.append({"path": self.path, "body": body})
            if body.get("stream"):
                raw = b'data: {"choices":[{"delta":{"content":"noop"}}]}\n\ndata: [DONE]\n\n'
                ctype = "text/event-stream"
            else:
                content = '{"outcome":"completed","evidence":"visible","plan":""}'
                raw = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
                ctype = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    try:
        async def _exercise() -> None:
            llm = ExtDualModeLLM(
                LLMConfig(base_url=base, api_key_value="k", model="gpt-5", dialect="deepseek"),
            )
            try:
                assert llm._endpoint() == llm._completions_endpoint() == f"{base}/chat/completions"
                verified = await llm.verify_reflection([{"role": "user", "content": "check"}])
                assert "completed" in verified.content
                await llm.prefill_cache([{"role": "user", "content": "check"}])
            finally:
                await llm.aclose()

        asyncio.run(_exercise())
    finally:
        srv.shutdown()
        srv.server_close()

    assert len(requests) == 3
    assert all(req["path"] == "/v1/chat/completions" for req in requests)
    assert requests[0]["body"].get("max_tokens") == 2048
    for req in requests[1:]:
        assert req["body"].get("max_tokens") == 1
    for req in requests:
        assert "max_completion_tokens" not in req["body"]


def test_missing_ffmpeg_ring_close_and_report_security(tmp_path: Path) -> None:
    rec = StreamVideoRecorder(lambda: None, str(tmp_path / "x.mp4"), ffmpeg_bin="definitely-missing-ffmpeg-bin")
    assert rec.start() is False
    dec = H264StreamDecoder(320, 240, ffmpeg_bin="definitely-missing-ffmpeg-bin")
    assert dec.start() is False

    ring = FrameRingBuffer()
    fr = ring.push(width=10, height=10, jpeg_bytes=b"\xff\xd8\xff\xd9")
    assert fr.mono_ts > 0.0
    ring.close()
    assert asyncio.run(ring.wait_after(fr.seq, timeout_ms=500)) is None
    assert build_device_ws_url("http://127.0.0.1:9", "vnc", "d1", tier="jpeg").endswith("?tier=jpeg")

    assert SessionConfig(case_name="c").chunk_steps is True
    assert not has_cjk("Verify total badge") and has_cjk("验证徽章")
    assert "previous output failed" in build_repair_feedback(1, 3, "err", english=True).lower()
    assert "roi_requests" in build_roi_prompt_hint("frames/a.jpg", (100, 100), english=True)
    ledger = CrossStageLedger()
    ledger.record("order_id", "ORD-1", stage_index=1)
    ledger_txt = ledger.format_prompt_block(2, english=True)
    assert "Prior CrossStageLedger" in ledger_txt and "Ledger hint:" in ledger_txt

    with pytest.raises(ValueError):
        make_run_dir(tmp_path, "../escape")

    secret_file = tmp_path / "secret.json"
    atomic_write_text(secret_file, "{}\n")
    if os.name == "posix":
        assert stat.S_IMODE(secret_file.stat().st_mode) == 0o600

    assert _safe_href("javascript:alert(1)") == ""
    assert _safe_href("  data:text/html,<script>") == ""
    escaped = _safe_embed_json({"x": "</script><!--\u2028\u2029&"})
    assert "</script>" not in escaped and "\\u003c" in escaped and "\\u2028" in escaped

    run_dir = make_run_dir(tmp_path, "safe_run_1")
    (run_dir / "goal.txt").write_text("Verify __VIEWER_JS__ </script> text", encoding="utf-8")
    (run_dir / "strong-review.js").write_text("alert(1)", encoding="utf-8")
    (run_dir / "summary.json").write_text(json.dumps({
        "run_id": "safe_run_1",
        "case_name": "english_case",
        "platform": "web",
        "ok": True,
        "outcome": "pass",
        "recording_path": "../outside.mp4",
        "stages": [],
    }), encoding="utf-8")
    html_out = render_unified_html_report(run_dir)
    assert '<html lang="en"' in html_out
    assert '<script src="./strong-review.js">' not in html_out
    assert 'strong-review.js"' not in html_out
    assert html_out.count('data-asd-viewer="1"') == 1
    assert "outside.mp4" not in html_out
    assert "__VIEWER_JS__" in html_out  # preserved literally inside JSON without single-pass collision

    (run_dir / "strong-review.json").write_text(json.dumps({"status": "confirmed", "summary": "ok"}), encoding="utf-8")
    html_with_sr = render_unified_html_report(run_dir)
    assert html_with_sr.count('data-asd-viewer="1"') == 1
    assert 'id="anyscreendive-strong-review-data"' in html_with_sr

    from skydive_ext.report.html_report import write_batch_report
    from skydive_ext.report.unified_html_report import _forensics_html

    assert "javascript:" not in _forensics_html({"forensics_path": "javascript:alert(1)"}, False, [], ".")
    _, batch_html = write_batch_report(tmp_path / "batch", [{"run_id": "r1", "case_name": "c", "platform": "web", "ok": True, "report_rel": "javascript:alert(1)"}])
    batch_txt = batch_html.read_text(encoding="utf-8")
    assert "javascript:" not in batch_txt
    assert batch_txt.count('data-asd-viewer="1"') == 1


def test_deepseek_fast_extras_gating_and_fast_action_wall_watchdog() -> None:
    ds = ExtDualModeLLM(
        LLMConfig(base_url="http://127.0.0.1:1/v1", api_key_value="", model="deepseek-v4.1-flash", dialect="deepseek"),
        stateful_kv=False,
    )
    payload = ds.build_fast_action_payload([{"role": "user", "content": "hi"}])
    assert payload["reasoning_effort"] == "none"
    assert payload["chat_template_kwargs"]["enable_thinking"] is False
    assert ds._supports_template_kwargs() is False
    asyncio.run(ds.aclose())

    gpt = ExtDualModeLLM(
        LLMConfig(base_url="https://api.openai.com/v1", api_key_value="k", model="gpt-5", dialect="deepseek")
    )
    gp = gpt.build_fast_action_payload([{"role": "user", "content": "hi"}])
    assert "max_completion_tokens" in gp and "chat_template_kwargs" not in gp
    asyncio.run(gpt.aclose())

    qwen = ExtDualModeLLM(
        LLMConfig(base_url="https://api.example.org/v1", api_key_value="k", model="qwen4", dialect="qwen4"),
        stateful_kv=False,
    )
    qp = qwen.build_fast_action_payload([{"role": "user", "content": "hi"}])
    assert qp["chat_template_kwargs"]["enable_thinking"] is False
    asyncio.run(qwen.aclose())

    class _SlowHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.flush()
            time.sleep(0.6)
            with contextlib.suppress(Exception):
                self.wfile.write(b"data: [DONE]\n\n")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    try:
        llm = ExtDualModeLLM(
            LLMConfig(base_url=base, api_key_value="k", model="deepseek-test", dialect="deepseek", timeout_s=5.0),
            stateful_kv=False, wall_timeout_s=0.15, max_retries=0,
        )

        async def _consume() -> _sllm.StructuredLLMError | None:
            try:
                async for _ in llm.stream_fast_action([{"role": "user", "content": "hi"}]):
                    pass
            except _sllm.StructuredLLMError as exc:
                return exc
            return None

        try:
            exc = asyncio.run(_consume())
            assert exc is not None and exc.error_code == "LLM_TIMEOUT" and exc.retryable is True
        finally:
            asyncio.run(llm.aclose())
    finally:
        srv.shutdown()
        srv.server_close()


def test_dual_mode_llm_shared_deadline_budget_exhausted_vs_llm_timeout() -> None:
    state = {"hits": 0, "sleep": 0.0}

    class _SlowHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.flush()
            if state["sleep"] > 0:
                time.sleep(state["sleep"])
            with contextlib.suppress(Exception):
                self.wfile.write(b"data: [DONE]\n\n")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _SlowHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _consume(llm_obj: ExtDualModeLLM) -> _sllm.StructuredLLMError | None:
        try:
            async for _ in llm_obj.stream_fast_action([{"role": "user", "content": "hi"}]):
                pass
        except _sllm.StructuredLLMError as exc:
            return exc
        return None

    def _cfg() -> LLMConfig:
        return LLMConfig(base_url=base, api_key_value="k", model="deepseek-test", dialect="deepseek", timeout_s=5.0)

    try:
        # Remaining <= 0.5s: both fast-action and reflection abort cleanly before starting a doomed call.
        llm = ExtDualModeLLM(
            _cfg(), stateful_kv=False, wall_timeout_s=60.0, max_retries=0,
            deadline_monotonic=time.monotonic() + 0.2,
        )
        try:
            exc = asyncio.run(_consume(llm))
            assert exc is not None and exc.error_code == _sllm.BUDGET_EXHAUSTED and exc.retryable is False
            with pytest.raises(_sllm.StructuredLLMError) as refl_exc:
                asyncio.run(llm.reflect_low_thinking([{"role": "user", "content": "hi"}]))
            assert refl_exc.value.error_code == _sllm.BUDGET_EXHAUSTED and refl_exc.value.retryable is False
            assert state["hits"] == 0
        finally:
            asyncio.run(llm.aclose())

        # Bounded by shared deadline (~0.8s), not the configured 60s wall timeout.
        state.update({"hits": 0, "sleep": 1.5})
        llm2 = ExtDualModeLLM(
            _cfg(), stateful_kv=False, wall_timeout_s=60.0, max_retries=0,
            deadline_monotonic=time.monotonic() + 0.8,
        )
        try:
            t0 = time.monotonic()
            exc2 = asyncio.run(_consume(llm2))
            assert exc2 is not None and exc2.error_code == _sllm.BUDGET_EXHAUSTED and exc2.retryable is False
            assert (time.monotonic() - t0) < 1.4 and state["hits"] == 1
        finally:
            asyncio.run(llm2.aclose())

        state.update({"hits": 0, "sleep": 1.5})
        llm3 = ExtDualModeLLM(
            _cfg(), stateful_kv=False, wall_timeout_s=60.0, max_retries=0,
            deadline_monotonic=time.monotonic() + 0.8,
        )
        try:
            t0 = time.monotonic()
            with pytest.raises(_sllm.StructuredLLMError) as refl_budget:
                asyncio.run(llm3.reflect_low_thinking([{"role": "user", "content": "hi"}]))
            assert refl_budget.value.error_code == _sllm.BUDGET_EXHAUSTED and refl_budget.value.retryable is False
            assert (time.monotonic() - t0) < 1.2 and state["hits"] == 1
        finally:
            asyncio.run(llm3.aclose())

        # Configured wall timeout still surfaces LLM_TIMEOUT when the shared run deadline is absent.
        state.update({"hits": 0, "sleep": 0.5})
        llm4 = ExtDualModeLLM(_cfg(), stateful_kv=False, wall_timeout_s=0.15, max_retries=0)
        try:
            exc4 = asyncio.run(_consume(llm4))
            assert exc4 is not None and exc4.error_code == "LLM_TIMEOUT" and exc4.retryable is True
        finally:
            asyncio.run(llm4.aclose())
    finally:
        srv.shutdown()
        srv.server_close()


def test_dual_mode_llm_default_25s_watchdog_and_single_timeout_retry() -> None:
    from skydive_ext.engine.llm_hooks import DEFAULT_FAST_ACTION_TIMEOUT_S

    assert DEFAULT_FAST_ACTION_TIMEOUT_S == 25.0
    def_cfg = LLMConfig(base_url="http://127.0.0.1:1/v1", api_key_value="k", model="deepseek-test", dialect="deepseek", timeout_s=60.0)
    assert ExtDualModeLLM(def_cfg, stateful_kv=False).wall_timeout_s == 25.0
    assert ExtDualModeLLM(def_cfg, stateful_kv=False, wall_timeout_s=42.0).wall_timeout_s == 42.0

    state = {"hits": 0, "fail_first": True, "sleep": 0.5}

    class _FlakySSEHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            state["hits"] += 1
            hit = state["hits"]
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.flush()
            if state["fail_first"] and hit == 1:
                time.sleep(state["sleep"])
                return
            if not state["fail_first"]:
                time.sleep(state["sleep"])
                return
            chunk = json.dumps({"choices": [{"delta": {"content": "click 10 20"}, "finish_reason": "stop"}]})
            with contextlib.suppress(Exception):
                self.wfile.write(f"data: {chunk}\n\ndata: [DONE]\n\n".encode())
                self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _FlakySSEHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    def _cfg() -> LLMConfig:
        return LLMConfig(base_url=base, api_key_value="k", model="deepseek-test", dialect="deepseek", timeout_s=5.0)

    async def _collect(llm_obj: ExtDualModeLLM) -> str:
        return "".join([chunk async for chunk in llm_obj.stream_fast_action([{"role": "user", "content": "hi"}])])

    try:
        # Transient LLM_TIMEOUT retries once when remaining shared budget >= 8.0s.
        state.update({"hits": 0, "fail_first": True, "sleep": 0.5})
        llm_ok = ExtDualModeLLM(_cfg(), stateful_kv=False, wall_timeout_s=0.15, max_retries=0, deadline_monotonic=time.monotonic() + 12.0)
        try:
            assert "click 10 20" in asyncio.run(_collect(llm_ok))
            assert state["hits"] == 2
        finally:
            asyncio.run(llm_ok.aclose())

        # No retry when remaining budget < 8.0s (even before deadline hits 0.5s).
        state.update({"hits": 0, "fail_first": False, "sleep": 0.5})
        llm_low = ExtDualModeLLM(_cfg(), stateful_kv=False, wall_timeout_s=0.15, max_retries=0, deadline_monotonic=time.monotonic() + 5.0)
        try:
            with pytest.raises(_sllm.StructuredLLMError) as low_exc:
                asyncio.run(_collect(llm_low))
            assert low_exc.value.error_code == "LLM_TIMEOUT" and state["hits"] == 1
        finally:
            asyncio.run(llm_low.aclose())

        # Zero retry on BUDGET_EXHAUSTED (0.75s > MIN_START_BUDGET_S 0.5s starts attempt 1, then hits shared deadline).
        state.update({"hits": 0, "fail_first": False, "sleep": 1.2})
        llm_bud = ExtDualModeLLM(_cfg(), stateful_kv=False, wall_timeout_s=5.0, max_retries=1, deadline_monotonic=time.monotonic() + 0.75)
        try:
            with pytest.raises(_sllm.StructuredLLMError) as bud_exc:
                asyncio.run(_collect(llm_bud))
            assert bud_exc.value.error_code == _sllm.BUDGET_EXHAUSTED and state["hits"] == 1
        finally:
            asyncio.run(llm_bud.aclose())
    finally:
        srv.shutdown()
        srv.server_close()


def _valid_tiny_jpeg() -> bytes:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (120, 140, 160)).save(buf, format="JPEG")
    return buf.getvalue()


def test_sidecar_auditor_defaults_and_bounded_prior_audit_wait() -> None:
    from skydive_agent.types import ScreenFrame

    from skydive_ext.engine.sidecar_auditor import DEFAULT_AUDIT_TIMEOUT_S, SidecarAuditor
    from skydive_ext.report.schema import AuditResult

    assert DEFAULT_AUDIT_TIMEOUT_S == 35.0
    assert SidecarAuditor(base_url="http://127.0.0.1:1/v1", api_key="k", model="m")._timeout_s == 35.0
    assert SidecarAuditor(base_url="http://127.0.0.1:1/v1", api_key="k", model="m", timeout_s=12.0)._timeout_s == 12.0

    class _OkHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "after wait"}'}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _OkHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"

    async def _run() -> tuple[AuditResult, float]:
        auditor = SidecarAuditor(base_url=base, api_key="k", model="m", transient_retries=0, timeout_s=0.75)
        frame = ScreenFrame(_valid_tiny_jpeg(), 8, 8, seq=1, ts=time.time(), mime_type="image/jpeg")
        t0 = time.monotonic()
        res = await auditor._run_audit(
            stage_index=2, action="Verify", assert_spec="ok", frame=frame,
            context_frames=[], frame_paths=["frames/s2.jpg"], extra_facts={}, prior_events=[asyncio.Event()],
        )
        elapsed = time.monotonic() - t0
        await auditor.aclose()
        return res, elapsed

    try:
        res, elapsed = asyncio.run(_run())
    finally:
        srv.shutdown()
        srv.server_close()
    assert elapsed < 1.1 and res.ok is False and res.verdict == "inconclusive"
    assert res.meta.get("error_code") == "BUDGET_EXHAUSTED"
    assert res.meta.get("prior_audit_wait_timed_out") is True
    assert float(res.meta.get("prior_audit_wait_ms") or 0.0) >= 600.0


def test_unified_audit_prompt_prefix_role_tokens_budget_and_before_after() -> None:
    from skydive_agent.types import ScreenFrame

    from skydive_ext.engine.audit_prompts import (
        AUDIT_MULTI_ASSERT_SYSTEM_PROMPT,
        AUDIT_MULTI_ASSERT_SYSTEM_PROMPT_EN,
        AUDIT_TIER1_SYSTEM_PROMPT,
        AUDIT_TIER1_SYSTEM_PROMPT_EN,
        AUDIT_TIER2_SYSTEM_PROMPT,
        AUDIT_TIER2_SYSTEM_PROMPT_EN,
        get_audit_output_instructions,
    )
    from skydive_ext.engine.session_helpers import audit_drain_reserve_s, splitter_budget_cap_s
    from skydive_ext.engine.sidecar_auditor import SidecarAuditor
    from skydive_ext.engine.token_tracker import TokenUsageAccumulator, token_role
    from skydive_ext.report.verdict import resolve_failure_kind

    assert AUDIT_TIER1_SYSTEM_PROMPT == AUDIT_TIER2_SYSTEM_PROMPT == AUDIT_MULTI_ASSERT_SYSTEM_PROMPT
    assert AUDIT_TIER1_SYSTEM_PROMPT_EN == AUDIT_TIER2_SYSTEM_PROMPT_EN == AUDIT_MULTI_ASSERT_SYSTEM_PROMPT_EN
    assert "\u9884\u53d1" not in AUDIT_TIER1_SYSTEM_PROMPT and "模拟" in AUDIT_TIER1_SYSTEM_PROMPT
    assert "key_points_checked" in get_audit_output_instructions(is_multi=True, is_tier2=False, english=True)

    tracker = TokenUsageAccumulator()
    with token_role("splitter"):
        tracker.record({"prompt_tokens": 100, "completion_tokens": 20, "prompt_cache_hit_tokens": 40})
    with token_role("auditor"):
        tracker.record({"prompt_tokens": 80, "completion_tokens": 10, "cached_tokens": 50})
    tracker.record({"prompt_tokens": 60, "completion_tokens": 5, "cached_tokens": 30}, role="executor")
    tracker.record({"prompt_tokens": 40, "completion_tokens": 5, "cached_tokens": 10}, role="replan")
    td = tracker.to_dict()
    assert td["cached"] == 130 and td["by_role"]["splitter"]["cached"] == 40
    assert td["by_role"]["auditor"]["cached"] == 50 and td["by_role"]["executor"]["cached"] == 30
    assert td["by_role"]["replan"]["cached"] == 10

    assert 10.0 <= splitter_budget_cap_s(120.0, 120.0) < 120.0
    assert audit_drain_reserve_s(120.0, enable_audit=True) >= 10.0
    assert audit_drain_reserve_s(120.0, enable_audit=False) == 0.0
    assert resolve_failure_kind(outcome="fail", fatal_error="BUDGET_EXHAUSTED") == "wall_budget_exceeded"
    assert resolve_failure_kind(outcome="fail", fatal_error="LLM_TIMEOUT") == "timeout"

    # Pre-dedup before_after_identical: [BEFORE, MID==BEFORE, AFTER!=BEFORE] must NOT be marked identical.
    seen_prompts: list[str] = []

    class _AuditHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or "0")).decode())
            user_blocks = body["messages"][1]["content"]
            seen_prompts.append(str(user_blocks[0]["text"]))
            raw = json.dumps({"choices": [{"message": {"content": '{"ok": true, "verdict": "pass", "why": "ok"}'}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    import io

    from PIL import Image

    def _jpg(c: tuple[int, int, int]) -> bytes:
        b = io.BytesIO()
        Image.new("RGB", (12, 12), c).save(b, format="JPEG")
        return b.getvalue()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _AuditHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        async def _check() -> None:
            aud = SidecarAuditor(base_url=f"http://127.0.0.1:{srv.server_address[1]}/v1", api_key="k", model="m", transient_retries=0)
            f_a = ScreenFrame(_jpg((10, 20, 30)), 12, 12, seq=1, ts=1.0, mime_type="image/jpeg")
            f_b = ScreenFrame(_jpg((220, 40, 50)), 12, 12, seq=2, ts=2.0, mime_type="image/jpeg")
            await aud._run_audit(stage_index=1, action="act", assert_spec="ok", frame=f_b, context_frames=[f_a, f_a], frame_paths=[], extra_facts={})
            await aud._run_audit(stage_index=2, action="act", assert_spec="ok", frame=f_a, context_frames=[f_a], frame_paths=[], extra_facts={})
            await aud.aclose()

        asyncio.run(_check())
    finally:
        srv.shutdown()
        srv.server_close()
    assert "byte-identical" not in seen_prompts[0] and "byte-identical" in seen_prompts[1]


def test_sidecar_auditor_tier2_budget_gate_and_tier1_preservation() -> None:
    from skydive_agent.types import ScreenFrame

    from skydive_ext.engine.sidecar_auditor import DEFAULT_MIN_TIER2_BUDGET_S, SidecarAuditor
    from skydive_ext.report.schema import AuditResult

    assert DEFAULT_MIN_TIER2_BUDGET_S == 20.0
    assert SidecarAuditor(base_url="http://127.0.0.1:1/v1", api_key="k", model="m")._min_tier2_budget_s == 20.0
    state: dict[str, Any] = {"hits": [], "t2_sleep": 0.0, "t1_sleep": 0.0}

    class _TierHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode("utf-8"))
            model = str(body.get("model") or "")
            state["hits"].append(model)
            if model == "tier2-m" and state["t2_sleep"] > 0:
                time.sleep(state["t2_sleep"])
            elif model == "tier1-m" and state["t1_sleep"] > 0:
                time.sleep(state["t1_sleep"])
            content = json.dumps({
                "ok": False, "verdict": "fail", "observed": "price shows 99", "why": "wrong price",
                "key_points_checked": [{"point": "price is 100", "ok": False, "verdict": "fail", "evidence": "shows 99"}],
            })
            raw = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
            with contextlib.suppress(Exception):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _TierHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/v1"
    frame = ScreenFrame(_valid_tiny_jpeg(), 8, 8, seq=1, ts=time.time(), mime_type="image/jpeg")

    async def _run_cases() -> tuple[list[AuditResult], list[AuditResult], list[AuditResult]]:
        # Case A: remaining < 20s skips Tier-2 and preserves Tier-1 completely.
        state.update({"hits": [], "t2_sleep": 0.0, "t1_sleep": 0.0})
        a1 = SidecarAuditor(base_url=base, api_key="k", model="tier1-m", tier2_model="tier2-m", transient_retries=0, timeout_s=5.0)
        a1.enqueue(stage_index=1, action="Check", assert_spec="price is 100", frame=frame, frame_paths=["frames/s1.jpg"])
        r1 = await a1.drain(timeout_s=5.0)
        assert state["hits"] == ["tier1-m"]
        await a1.aclose()

        # Case B: Tier-2 starts then gets cancelled by drain(); Tier-1 evidence MUST NOT be overwritten.
        state.update({"hits": [], "t2_sleep": 2.0, "t1_sleep": 0.0})
        a2 = SidecarAuditor(
            base_url=base, api_key="k", model="tier1-m", tier2_model="tier2-m",
            transient_retries=0, timeout_s=10.0, min_tier2_budget_s=0.2,
        )
        a2.enqueue(stage_index=2, action="Check", assert_spec="price is 100", frame=frame, frame_paths=["frames/s2.jpg"])
        r2 = await a2.drain(timeout_s=0.35)
        await a2.aclose()

        # Case C: Tier-1 cancelled before finishing still keeps its enqueued frame_paths.
        state.update({"hits": [], "t2_sleep": 0.0, "t1_sleep": 1.5})
        a3 = SidecarAuditor(base_url=base, api_key="k", model="tier1-m", transient_retries=0, timeout_s=5.0)
        a3.enqueue(stage_index=3, action="Check", assert_spec="price is 100", frame=frame, frame_paths=["frames/pending.jpg"])
        r3 = await a3.drain(timeout_s=0.2)
        await a3.aclose()
        return r1, r2, r3

    try:
        r1, r2, r3 = asyncio.run(_run_cases())
    finally:
        srv.shutdown()
        srv.server_close()

    assert r1[0].verdict == "fail" and r1[0].why == "wrong price" and r1[0].frame_paths == ["frames/s1.jpg"]
    assert r1[0].meta.get("observed") == "price shows 99" and r1[0].meta.get("tier2_skipped_reason") == "insufficient_budget"
    assert len(r1[0].key_points_checked) == 1

    assert r2[0].tier == 1 and r2[0].verdict == "fail" and r2[0].why == "wrong price"
    assert r2[0].frame_paths == ["frames/s2.jpg"] and r2[0].meta.get("observed") == "price shows 99"
    assert len(r2[0].key_points_checked) == 1
    assert r2[0].meta.get("tier2_skipped_reason") == "cancelled_by_drain" and r2[0].meta.get("budget_exhausted") is True

    assert r3[0].verdict == "inconclusive" and r3[0].frame_paths == ["frames/pending.jpg"]
    assert r3[0].meta.get("audit_timeout") is True and r3[0].meta.get("error_code") == "BUDGET_EXHAUSTED"
