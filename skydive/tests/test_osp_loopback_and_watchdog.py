"""Real loopback HTTP + subprocess stdin-EOF watchdog integration tests (zero transport mocks)."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit


def _start_loopback_osp_server() -> tuple[ThreadingHTTPServer, dict[str, Any]]:
    state: dict[str, Any] = {
        "generation": 3,
        "ro_hits": 0,
        "rw_hits": 0,
        "last_input": None,
        "last_screenshot_path": "",
        "ledger_sent": False,
    }
    tiny_jpg = base64.b64encode(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\xff\xd9").decode("ascii")

    class _Handler(BaseHTTPRequestHandler):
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
            if self.path == "/api/v1/devices?pluginId=usb-android":
                return self._send_json(200, {
                    "ok": True,
                    "devices": [{
                        "id": "127.0.0.1:5555",
                        "pluginId": "usb-android",
                        "platform": "desktop",
                        "generation": state["generation"],
                        "capabilities": {"platform": "desktop", "codecs": ["dirty-rect"], "inputs": ["mouse", "keyboard"], "nativeWidth": 800, "nativeHeight": 600},
                        "meta": {"currentUrl": "https://example.org/home"},
                    }],
                })
            if self.path.split("?", 1)[0].endswith("/screenshot"):
                state["last_screenshot_path"] = self.path
                return self._send_json(200, {
                    "ok": True,
                    "mimeType": "image/jpeg",
                    "width": 800,
                    "height": 600,
                    "generation": state["generation"],
                    "meta": {"currentUrl": "https://example.org/updated"},
                    "dataBase64": tiny_jpg,
                })
            if self.path.endswith("/tools"):
                return self._send_json(200, {
                    "toolkits": [{
                        "toolkitId": "demo",
                        "splitterHints": ["Prefer navigate for URLs"],
                        "tools": [
                            {"name": "read_state", "description": "Read", "timeoutMs": 5000, "readOnly": True, "idempotent": True},
                            {"name": "write_once", "description": "Write", "timeoutMs": 5000, "readOnly": False, "idempotent": False},
                        ],
                    }]
                })
            return self._send_json(404, {"ok": False})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            if self.path.endswith("/lease"):
                return self._send_json(200, {"ok": True, "leaseId": "lease-1"})
            if self.path.endswith("/input"):
                state["last_input"] = body
                if "expectedGeneration" in body and body.get("expectedGeneration") != state["generation"]:
                    return self._send_json(409, {"ok": False, "errorCode": "STALE_TARGET_GENERATION", "generation": state["generation"]})
                return self._send_json(200, {"ok": True, "generation": state["generation"], "observedAlert": "Permission requested"})
            if self.path.endswith("/tools/demo/read_state"):
                state["ro_hits"] += 1
                if state["ro_hits"] == 1:
                    return self._send_json(503, {"ok": False, "errorCode": "TRANSIENT"})
                return self._send_json(200, {"ok": True, "summary": "ok", "data": {"ledger_entries": [{"key": "order_id", "value": "ORD-42"}]}})
            if self.path.endswith("/tools/demo/write_once"):
                state["rw_hits"] += 1
                return self._send_json(504, {"ok": False, "errorCode": "TOOL_TIMEOUT", "outcomeUnknown": True})
            return self._send_json(404, {"ok": False})

        def do_DELETE(self) -> None:
            return self._send_json(200, {"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, state


def test_osp_loopback_generation_alert_dirty_rect_and_tool_safety() -> None:
    srv, state = _start_loopback_osp_server()
    base_url = f"http://127.0.0.1:{srv.server_address[1]}"
    ledger_seen: list[tuple[str, list[dict[str, Any]]]] = []

    async def _exercise() -> None:
        dev = OspDeviceBackend(base_url=base_url, plugin_id="usb-android", device_id="127.0.0.1:5555", acquire_lease=True)
        tk = RemoteHttpToolkit(
            base_url=base_url,
            plugin_id="usb-android",
            device_id="127.0.0.1:5555",
            on_ledger_entries=lambda name, entries: ledger_seen.append((name, entries)),
        )
        try:
            await dev.start()
            assert dev.uses_dirty_rect is True
            assert dev.has_screenshot_poll is True
            assert dev.active_target_generation == 3
            assert dev.current_url == "https://example.org/updated"

            stale = await dev.send_input([{"type": "system_key", "key": "back"}], expected_generation=1)
            assert stale.ok is False and stale.error == "STALE_TARGET_GENERATION"

            ok_res = await dev.send_input([{"type": "system_key", "key": "enter"}], expected_generation=3)
            assert ok_res.ok is True
            assert state["last_input"]["expectedGeneration"] == 3
            alert = dev.consume_observed_alert()
            assert alert is not None and alert["text"] == "Permission requested"

            # expectedGeneration < 1 is omitted; screenshot forwards maxEdge/quality query params.
            await dev.capture_screen_frame(max_edge=960, quality=70)
            assert "maxEdge=960" in state["last_screenshot_path"] and "quality=70" in state["last_screenshot_path"]
            assert (await dev.send_input([{"type": "system_key", "key": "enter"}], expected_generation=0)).ok is True
            assert "expectedGeneration" not in state["last_input"]

            # Desktop tap(hold_ms>=500) stays left button + emits wait; swipe emits waits summing to duration_ms.
            assert (await dev.tap(0.5, 0.5, hold_ms=700)).ok is True
            assert state["last_input"]["events"] == [
                {"type": "pointer", "action": "down", "x": 0.5, "y": 0.5, "button": "left"},
                {"type": "wait", "durationMs": 700},
                {"type": "pointer", "action": "up", "x": 0.5, "y": 0.5, "button": "left"},
            ]
            assert (await dev.swipe(0.1, 0.2, 0.9, 0.2, duration_ms=300)).ok is True
            waits = [e["durationMs"] for e in state["last_input"]["events"] if e["type"] == "wait"]
            assert waits and sum(waits) == 300

            assert (await dev.clear_text()).ok is True
            assert state["last_input"]["events"] == [
                {"type": "key", "key": "a", "action": "press", "modifiers": ["ctrl"]},
                {"type": "system_key", "key": "backspace"},
            ]
            dev.platform = "macos"
            assert (await dev.clear_text()).ok is True
            assert state["last_input"]["events"][0]["modifiers"] == ["meta"]

            assert (await dev.hover(0.25, 0.75)).ok is True
            assert state["last_input"]["events"] == [
                {"type": "pointer", "action": "hover", "x": 0.25, "y": 0.75},
            ]

            await tk.fetch_manifest()
            assert tk.splitter_hints() == ["Prefer navigate for URLs"]
            ro_res = await tk.call("read_state", {}, dev)
            assert ro_res.ok is True
            assert state["ro_hits"] == 2
            assert ledger_seen == [("read_state", [{"key": "order_id", "value": "ORD-42"}])]
            assert tk.has_write_action is False

            rw_res = await tk.call("write_once", {"x": 1}, dev)
            assert rw_res.ok is False and rw_res.outcome_unknown is True
            assert state["rw_hits"] == 1
            assert tk.has_write_action is True
        finally:
            await tk.close()
            await dev.stop()

    try:
        asyncio.run(_exercise())
    finally:
        srv.shutdown()
        srv.server_close()


def test_stdin_eof_watchdog_flushes_interrupted_report_within_5s(tmp_path: Path) -> None:
    env = {**os.environ, "ANYSCREENDIVE_PARENT_WATCHDOG": "1"}
    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "skydive_ext",
            "run",
            "--hold-for-watchdog",
            "--run-id",
            "wd_run",
            "--runs-dir",
            str(tmp_path),
            "--platform",
            "web",
            "--quiet",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    time.sleep(0.35)
    assert proc.poll() is None
    t0 = time.monotonic()
    assert proc.stdin is not None
    proc.stdin.close()
    rc = proc.wait(timeout=5.0)
    elapsed = time.monotonic() - t0
    assert rc != 0
    assert elapsed < 5.0
    summary = json.loads((tmp_path / "wd_run" / "summary.json").read_text(encoding="utf-8"))
    card = json.loads((tmp_path / "wd_run" / "run-card.json").read_text(encoding="utf-8"))
    assert summary["meta"]["interrupted"] is True
    assert summary["passed"] is False
    assert card["status"] == "interrupted"
