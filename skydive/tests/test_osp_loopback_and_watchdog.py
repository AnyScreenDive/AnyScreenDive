"""Real loopback HTTP + subprocess stdin-EOF watchdog integration tests (zero transport mocks)."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import shutil
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest
from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

from skydive_ext.devices.osp_device import OspDeviceBackend
from skydive_ext.tools.remote_http_toolkit import RemoteHttpToolkit


def _valid_tiny_jpg_b64() -> str:
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (30, 120, 210)).save(buf, format="JPEG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _start_loopback_osp_server() -> tuple[ThreadingHTTPServer, dict[str, Any]]:
    state: dict[str, Any] = {
        "generation": 3,
        "ro_hits": 0,
        "rw_hits": 0,
        "shot_hits": 0,
        "last_input": None,
        "last_screenshot_path": "",
        "ledger_sent": False,
        "screenshot_override": None,
    }
    tiny_jpg = _valid_tiny_jpg_b64()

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
                state["shot_hits"] += 1
                state["last_screenshot_path"] = self.path
                b64_data = tiny_jpg if state["screenshot_override"] is None else state["screenshot_override"]
                return self._send_json(200, {
                    "ok": True,
                    "mimeType": "image/jpeg",
                    "width": 800,
                    "height": 600,
                    "generation": state["generation"],
                    "meta": {"currentUrl": "https://example.org/updated"},
                    "dataBase64": b64_data,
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

            # 0x30 dirty-rect event-driven wakeup: O(1) flag peek, zero idle storm, <30ms wakeup on BATCH_END.
            from skydive_ext.devices import osp_wire as _ow

            pkt_mid = _ow.encode_osp_frame(kind=_ow.FRAME_DIRTY_RECT, flags=0, payload=b"\x00" * 16)
            pkt_end = _ow.encode_osp_frame(kind=_ow.FRAME_DIRTY_RECT, flags=_ow.DIRTY_BATCH_END, payload=b"\x00" * 16)
            assert _ow.peek_dirty_rect_flags(pkt_mid) == 0 and _ow.peek_dirty_rect_flags(pkt_end) == _ow.DIRTY_BATCH_END
            assert _ow.peek_dirty_rect_flags(_ow.encode_osp_frame(kind=_ow.FRAME_JPEG, payload=b"x")) is None
            assert _ow.peek_dirty_rect_flags(b"\x30\x00") is None
            state["shot_hits"] = 0
            dev._handle_binary_frame(pkt_mid)
            await asyncio.sleep(0.12)
            assert state["shot_hits"] == 0  # idle 3.0s heartbeat + mid-tile does not spam /screenshot
            t_wake = time.perf_counter()
            dev._handle_binary_frame(pkt_end)
            for _ in range(30):
                if state["shot_hits"] >= 1:
                    break
                await asyncio.sleep(0.01)
            assert state["shot_hits"] == 1 and (time.perf_counter() - t_wake) < 0.25
            dev._handle_binary_frame(_ow.encode_osp_frame(kind=_ow.FRAME_DIRTY_RECT, flags=_ow.DIRTY_REFRESH, payload=b"\x00" * 16))
            await asyncio.sleep(0.08)
            assert state["shot_hits"] >= 2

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
            prev_seq = dev.ring.seq
            for bad_b64 in ("", base64.b64encode(b"not-a-jpeg").decode("ascii")):
                state["screenshot_override"] = bad_b64
                with pytest.raises(ValueError):
                    await dev.capture_screen_frame(max_edge=960, quality=70)
            state["screenshot_override"] = None
            assert dev.ring.seq == prev_seq
            dev.last_scroll_feedback, dev.last_scroll_moved = "stale", False
            assert (await dev.send_input([{"type": "system_key", "key": "enter"}], expected_generation=0)).ok is True
            assert dev.last_scroll_feedback == "" and dev.last_scroll_moved is True
            assert dev._stopped is False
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
            assert dev._stopped is True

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
            "--has-write-action",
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
    assert summary["has_write_action"] is True
    assert card["status"] == "interrupted"
    assert card["hasWriteAction"] is True


def _generate_loopback_ca_and_leaf(tmp_path: Path, openssl_bin: str) -> tuple[Path, Path, Path]:
    ca_key = tmp_path / "ca.key"
    ca_cert = tmp_path / "ca.pem"
    leaf_key = tmp_path / "leaf.key"
    leaf_csr = tmp_path / "leaf.csr"
    leaf_cert = tmp_path / "leaf.pem"
    ext_file = tmp_path / "leaf.ext"
    ext_file.write_text(
        "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
        encoding="utf-8",
    )
    ca_cnf = tmp_path / "ca.cnf"
    ca_cnf.write_text(
        "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=v3_ca\n"
        "[dn]\nCN=AnyScreenDive Test CA\n"
        "[v3_ca]\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always,issuer\n"
        "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            openssl_bin, "req", "-x509", "-newkey", "ec",
            "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
            "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "2",
            "-config", str(ca_cnf),
        ],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        [
            openssl_bin, "req", "-newkey", "ec",
            "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
            "-keyout", str(leaf_key), "-out", str(leaf_csr),
            "-subj", "/CN=127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        [
            openssl_bin, "x509", "-req", "-in", str(leaf_csr),
            "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial",
            "-out", str(leaf_cert), "-days", "2", "-extfile", str(ext_file),
        ],
        check=True,
        capture_output=True,
    )
    return ca_cert, leaf_cert, leaf_key


@pytest.mark.skipif(shutil.which("openssl") is None, reason="openssl not installed")
def test_osp_https_wss_scoped_core_ca_cert(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    openssl_bin = shutil.which("openssl")
    assert openssl_bin is not None
    ca_cert, leaf_cert, leaf_key = _generate_loopback_ca_and_leaf(tmp_path, openssl_bin)
    orig_ssl_cert_file = os.environ.get("SSL_CERT_FILE")
    monkeypatch.delenv("ANYSCREENDIVE_CORE_CA_CERT", raising=False)

    server_ssl = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_ssl.load_cert_chain(certfile=str(leaf_cert), keyfile=str(leaf_key))
    tiny_jpg = _valid_tiny_jpg_b64()

    def _json_response(status: int, payload: dict[str, Any]) -> Response:
        raw = json.dumps(payload).encode("utf-8")
        return Response(
            status,
            "OK" if status == 200 else "Not Found",
            Headers([
                ("Content-Type", "application/json"),
                ("Content-Length", str(len(raw))),
                ("Connection", "close"),
            ]),
            raw,
        )

    server_state = {"generation": 3}
    ws_sent = asyncio.Event()

    def _process_request(conn: ServerConnection, req: Request) -> Response | None:
        del conn
        path = req.path.split("?", 1)[0]
        if path.startswith("/ws/stream/"):
            return None
        if req.path == "/api/v1/devices?pluginId=remote-linux":
            return _json_response(200, {
                "ok": True,
                "devices": [{
                    "id": "desk-1",
                    "pluginId": "remote-linux",
                    "platform": "desktop",
                    "generation": server_state["generation"],
                    "capabilities": {"platform": "desktop", "codecs": ["dirty-rect"], "inputs": ["mouse", "keyboard"]},
                }],
            })
        if path.endswith("/screenshot"):
            return _json_response(200, {
                "ok": True, "mimeType": "image/jpeg", "width": 800, "height": 600,
                "generation": server_state["generation"], "dataBase64": tiny_jpg,
            })
        if path.endswith("/tools"):
            return _json_response(200, {
                "toolkits": [{"toolkitId": "desk", "tools": [{"name": "ping", "readOnly": True, "idempotent": True}]}]
            })
        if path.endswith("/lease"):
            return _json_response(200, {"ok": True, "leaseId": "lease-tls"})
        return _json_response(404, {"ok": False})

    async def _ws_handler(ws: ServerConnection) -> None:
        server_state["generation"] = 7
        await ws.send(json.dumps({"type": "generation", "generation": 7, "currentUrl": "https://example.org/wss"}))
        ws_sent.set()
        with contextlib.suppress(ConnectionClosed):
            async for _ in ws:
                pass

    async def _exercise() -> None:
        async with serve(_ws_handler, "127.0.0.1", 0, ssl=server_ssl, process_request=_process_request) as srv:
            port = srv.sockets[0].getsockname()[1]
            https_url = f"https://127.0.0.1:{port}"

            dev = OspDeviceBackend(
                base_url=https_url, plugin_id="remote-linux", device_id="desk-1",
                core_ca_cert=str(ca_cert), acquire_lease=True,
            )
            tk = RemoteHttpToolkit(
                base_url=https_url, plugin_id="remote-linux", device_id="desk-1",
                core_ca_cert=str(ca_cert),
            )
            dev_untrusted = OspDeviceBackend(
                base_url=https_url, plugin_id="remote-linux", device_id="desk-1",
                core_ca_cert="", acquire_lease=False,
            )
            tk_untrusted = RemoteHttpToolkit(
                base_url=https_url, plugin_id="remote-linux", device_id="desk-1",
                core_ca_cert="",
            )
            try:
                await dev.start()
                assert (await dev.capture_screen_frame()).width == 800
                await asyncio.wait_for(ws_sent.wait(), timeout=2.0)
                for _ in range(100):
                    if dev.active_target_generation == 7:
                        break
                    await asyncio.sleep(0.02)
                assert dev.active_target_generation == 7
                assert dev.current_url == "https://example.org/wss"

                await tk.fetch_manifest()
                assert [t.name for t in tk.list_tools()] == ["ping"]

                with pytest.raises(httpx.ConnectError):
                    await dev_untrusted.capture_screen_frame()
                with pytest.raises(httpx.ConnectError):
                    await tk_untrusted.fetch_manifest()

                monkeypatch.setenv("ANYSCREENDIVE_CORE_CA_CERT", str(ca_cert))
                dev_env = OspDeviceBackend(
                    base_url=https_url, plugin_id="remote-linux", device_id="desk-1", acquire_lease=False,
                )
                try:
                    assert (await dev_env.capture_screen_frame()).width == 800
                finally:
                    await dev_env.stop()

                assert os.environ.get("SSL_CERT_FILE") == orig_ssl_cert_file
            finally:
                await tk_untrusted.close()
                await dev_untrusted.stop()
                await tk.close()
                await dev.stop()

    asyncio.run(_exercise())


def test_foreground_app_aware_tracker_and_steady_state_silence() -> None:
    from skydive_ext.devices.protocol import (
        ForegroundAppAware,
        ForegroundTracker,
        normalize_foreground_state,
    )

    assert normalize_foreground_state(None) is None
    assert normalize_foreground_state({}) is None
    assert normalize_foreground_state({"activity": ".Main"}) is None
    norm = normalize_foreground_state({
        "packageName": "com.example.alpha",
        "activity": ".MainActivity",
        "isKeyguardShowing": False,
        "isSecureWindow": True,
        "imeShown": False,
    })
    assert norm == {
        "packageName": "com.example.alpha",
        "activity": ".MainActivity",
        "isKeyguardShowing": False,
        "isSecureWindow": True,
        "imeShown": False,
    }
    norm_min = normalize_foreground_state({"package": "com.example.beta", "ime_shown": True})
    assert norm_min == {
        "packageName": "com.example.beta",
        "activity": None,
        "isKeyguardShowing": None,
        "isSecureWindow": None,
        "imeShown": True,
    }

    fired: list[tuple[str, str, str]] = []
    tracker = ForegroundTracker(on_change=lambda note, prev, nxt: fired.append((note, prev, nxt)))
    assert tracker.observe(None) == ""
    assert tracker.observe("") == ""
    assert tracker.observe("com.example.alpha") == ""
    assert tracker.observe("com.example.alpha") == ""
    assert tracker.events == [] and fired == []
    assert tracker.transitions == ["com.example.alpha"]

    note1 = tracker.observe("com.example.beta")
    assert note1 == "[Foreground changed: com.example.alpha -> com.example.beta]"
    assert tracker.observe("com.example.beta") == ""
    note2 = tracker.observe("com.example.alpha")
    assert note2 == "[Foreground changed: com.example.beta -> com.example.alpha]"
    assert tracker.transitions == ["com.example.alpha", "com.example.beta"]
    assert tracker.events == [note1, note2]
    assert fired == [
        (note1, "com.example.alpha", "com.example.beta"),
        (note2, "com.example.beta", "com.example.alpha"),
    ]

    class _StubFg:
        def get_foreground_app(self) -> dict[str, Any] | None:
            return norm

    assert isinstance(_StubFg(), ForegroundAppAware)
    assert isinstance(
        OspDeviceBackend(base_url="http://127.0.0.1:1", plugin_id="p", device_id="d"),
        ForegroundAppAware,
    )


def test_osp_device_foreground_send_input_and_tool_loopback() -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from skydive_ext.tools.protocol import ToolkitSpec, ToolSpec

    calls: list[tuple[str, str]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

        def _send(self, status: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            calls.append(("GET", path))
            if path.endswith("/tools"):
                self._send(200, {
                    "toolkits": [{
                        "toolkitId": "device",
                        "tools": [{"name": "get_foreground_app", "readOnly": True, "idempotent": True}],
                    }],
                })
                return
            self._send(404, {"ok": False})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            if length > 0:
                self.rfile.read(length)
            path = self.path.split("?", 1)[0]
            calls.append(("POST", path))
            if path.endswith("/tools/device/get_foreground_app"):
                self._send(200, {
                    "ok": True,
                    "summary": "foreground",
                    "data": {
                        "packageName": "com.example.alpha",
                        "activity": ".HomeActivity",
                        "isKeyguardShowing": False,
                        "isSecureWindow": False,
                        "imeShown": False,
                    },
                })
                return
            if path.endswith("/input"):
                self._send(200, {
                    "ok": True,
                    "foreground": {
                        "packageName": "com.example.collab",
                        "activity": ".ShareActivity",
                        "imeShown": True,
                    },
                })
                return
            self._send(404, {"ok": False})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}"
    try:
        async def _exercise() -> None:
            dev = OspDeviceBackend(base_url=url, plugin_id="android-local", device_id="emu-1", acquire_lease=False)
            tk = RemoteHttpToolkit(base_url=url, plugin_id="android-local", device_id="emu-1")
            dev_no_tool = OspDeviceBackend(base_url=url, plugin_id="android-local", device_id="emu-1", acquire_lease=False)
            try:
                assert dev_no_tool.get_foreground_app() is None
                assert await dev_no_tool.refresh_foreground_app() is None
                assert not any(p.endswith("/get_foreground_app") for _, p in calls)

                await tk.fetch_manifest()
                dev.set_app_toolkit(tk)
                fg = await dev.refresh_foreground_app()
                assert fg == {
                    "packageName": "com.example.alpha",
                    "activity": ".HomeActivity",
                    "isKeyguardShowing": False,
                    "isSecureWindow": False,
                    "imeShown": False,
                }
                assert dev.package_name == "com.example.alpha"
                assert dev.get_foreground_app() == fg

                res = await dev.send_input([{"type": "pointer", "action": "down", "x": 0.5, "y": 0.5}])
                assert res.ok is True
                fg2 = dev.get_foreground_app()
                assert fg2 is not None and fg2["packageName"] == "com.example.collab"
                assert fg2["activity"] == ".ShareActivity" and fg2["imeShown"] is True
                assert dev.package_name == "com.example.collab"
            finally:
                await dev_no_tool.stop()
                await tk.close()
                await dev.stop()

        asyncio.run(_exercise())

        # Sync fallback outside a running event loop hits the declared tool cleanly.
        tk_sync = RemoteHttpToolkit(
            base_url=url,
            plugin_id="android-local",
            device_id="emu-1",
            toolkits=(ToolkitSpec(toolkit_id="device", tools=(ToolSpec(name="get_foreground_app", description="fg", read_only=True),)),),
        )
        dev_sync = OspDeviceBackend(base_url=url, plugin_id="android-local", device_id="emu-1", app_toolkit=tk_sync)
        got = dev_sync.get_foreground_app()
        assert got is not None and got["packageName"] == "com.example.alpha" and got["activity"] == ".HomeActivity"
        asyncio.run(tk_sync.close())
        asyncio.run(dev_sync.stop())
    finally:
        srv.shutdown()
        srv.server_close()


def test_osp_capability_role_routing_for_diagnostics_and_web_fixtures(tmp_path: Path) -> None:
    from skydive_ext.devices import osp_device, osp_diagnostics, osp_stream
    from skydive_ext.devices.osp_fixtures import apply_osp_web_fixtures
    from skydive_ext.tools.protocol import ToolkitSpec, ToolSpec

    for sym in (
        "OspDeviceBackend", "OspMockTracker", "ScreenCaptureEmptyError", "build_core_ssl_context",
        "build_device_http_url", "build_device_ws_url", "compute_input_timeout_s",
    ):
        assert hasattr(osp_device, sym)
    assert hasattr(osp_stream, "OspStreamSession") and hasattr(osp_diagnostics, "wait_web_post_action")

    invoked: list[tuple[str, dict[str, Any]]] = []

    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, _fmt: str, *_args: Any) -> None:
            return None

        def _send(self, code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path.endswith("/tools"):
                return self._send(200, {"toolkits": [{"toolkitId": "custom", "tools": [
                    {"name": "dom_probe", "diagnosticRole": "dom_locate", "acceptsScreenSize": True, "readOnly": True, "idempotent": True},
                    {"name": "health_probe", "diagnosticRole": "page_diagnostics", "readOnly": True, "idempotent": True},
                    {"name": "fg_probe", "diagnosticRole": "foreground_app", "readOnly": True, "idempotent": True},
                    {"name": "custom_cookies", "webFixtureRole": "cookies", "readOnly": False, "idempotent": True},
                    {"name": "custom_storage", "webFixtureRole": "storage", "readOnly": False, "idempotent": True},
                    {"name": "custom_headers", "webFixtureRole": "headers", "readOnly": False, "idempotent": True},
                    {"name": "custom_mocks", "webFixtureRole": "http_mock", "readOnly": False, "idempotent": True},
                ]}]})
            return self._send(404, {"ok": False})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            name = self.path.rsplit("/", 1)[-1]
            invoked.append((name, body))
            if name == "dom_probe":
                return self._send(200, {"ok": True, "summary": "dom", "data": {"elements": [{"tag": "button", "text": "Go", "nx": 0.5, "ny": 0.25}]}})
            if name == "health_probe":
                return self._send(200, {"ok": True, "summary": "ok", "data": {"readyState": "complete", "consoleErrors": ["e1"]}})
            if name == "fg_probe":
                return self._send(200, {"ok": True, "summary": "fg", "data": {"packageName": "com.custom.app"}})
            return self._send(200, {"ok": True, "summary": f"{name}:ok", "data": {}})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_port}"
    cookies_file = tmp_path / "cookies.json"
    cookies_file.write_text(json.dumps({"cookies": [{"name": "s", "value": "1"}], "origins": [{"origin": "https://a.test", "localStorage": [{"name": "k", "value": "v"}]}]}), encoding="utf-8")
    mock_file = tmp_path / "mock.json"
    mock_file.write_text(json.dumps({"rules": [{"match": {"url": "https://a.test/api"}, "response": {"status": 200}}]}), encoding="utf-8")
    try:
        async def _run() -> None:
            tk = RemoteHttpToolkit(base_url=base, plugin_id="web", device_id="w1")
            dev = OspDeviceBackend(base_url=base, plugin_id="web", device_id="w1", platform="web", app_toolkit=tk)
            try:
                await tk.fetch_manifest()
                dev.web_toolkit = tk
                assert await dev._inspect_click_target(0.5, 0.25) is not None
                assert '<button> "Go"' in dev.last_click_feedback
                diag = await dev.diagnose_page_health()
                assert diag is not None and dev.console_errors == ["e1"]
                fg = await dev.refresh_foreground_app()
                assert fg is not None and fg["packageName"] == "com.custom.app"
                applied = await apply_osp_web_fixtures(
                    tk, device=dev, default_url="https://a.test", cookies_file=cookies_file,
                    headers=("X-Test: 1",), http_mock_files=(mock_file,),
                )
                assert applied.tool_calls == ("custom_cookies", "custom_storage", "custom_headers", "custom_mocks")
            finally:
                await tk.close()
                await dev.stop()

        asyncio.run(_run())
        assert [n for n, _ in invoked] == [
            "dom_probe", "health_probe", "fg_probe",
            "custom_cookies", "custom_storage", "custom_headers", "custom_mocks",
        ]
        assert invoked[0][1].get("screenSize") == {"width": 1470, "height": 882}

        tk_sync = RemoteHttpToolkit(
            base_url=base, plugin_id="web", device_id="w1",
            toolkits=(ToolkitSpec(toolkit_id="custom", tools=(ToolSpec(name="fg_probe", description="fg", read_only=True, diagnostic_role="foreground_app"),)),),
        )
        dev_sync = OspDeviceBackend(base_url=base, plugin_id="web", device_id="w1", app_toolkit=tk_sync)
        got = dev_sync.get_foreground_app()
        assert got is not None and got["packageName"] == "com.custom.app"
        asyncio.run(tk_sync.close())
        asyncio.run(dev_sync.stop())
    finally:
        srv.shutdown()
        srv.server_close()
