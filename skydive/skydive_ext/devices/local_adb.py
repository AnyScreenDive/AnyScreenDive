"""Lightweight standalone CLI fallback DeviceBackend for local USB Android via `adb`."""

from __future__ import annotations

import asyncio
import contextlib
import shutil
import subprocess
import time
from typing import Any

from skydive_agent.actions.android_executor import (
    AndroidExecutor,
    capture_android_screen,
)
from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

from skydive_ext.devices._dispatch import DIRECTION_SWIPES
from skydive_ext.devices.h264_decoder import FrameRingBuffer, parse_jpeg_dimensions
from skydive_ext.devices.protocol import (
    ControlResult,
    DeviceCapabilities,
    DeviceFrame,
    DevicePlatform,
)

_DEVICE_DIMENSIONS: dict[str, tuple[int, int]] = {}


def query_android_display_size(serial: str, adb_path: str = "adb") -> tuple[int, int] | None:
    if serial in _DEVICE_DIMENSIONS:
        return _DEVICE_DIMENSIONS[serial]
    cmd = [adb_path, *(["-s", serial] if serial else []), "shell", "wm", "size"]
    with contextlib.suppress(Exception):
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True, timeout=5.0)
        for line in reversed(out.splitlines()):
            if "size:" in line.lower():
                tail = line.split(":", 1)[1].strip()
                w_s, _, h_s = tail.partition("x")
                w, h = int(w_s.strip()), int(h_s.strip())
                if w > 0 and h > 0:
                    _DEVICE_DIMENSIONS[serial] = (w, h)
                    return (w, h)
    return None


class LocalAdbDeviceBackend:
    """Direct ADB Android backend for standalone CLI usage outside Core."""

    def __init__(
        self,
        serial: str = "",
        *,
        adb_path: str | None = None,
        coord_space: str = "pixel",
        max_edge: int = 1470,
        jpeg_quality: int = 65,
    ) -> None:
        self.platform: DevicePlatform = "android"
        self.serial = serial
        self.adb_path = adb_path or shutil.which("adb") or "adb"
        self.coord_space = coord_space
        self.max_edge = max_edge
        self.jpeg_quality = jpeg_quality
        self.ring = FrameRingBuffer(max_frames=16)
        self._display_size: tuple[int, int] | None = None
        self._executor = AndroidExecutor(adb_path=self.adb_path, serial=serial, coord_space=coord_space)
        self._control_connected = False
        self.capabilities = DeviceCapabilities(
            platform="android",
            codecs=("jpeg",),
            inputs=("touch", "scroll", "keyboard", "system_keys"),
            supports_hardware_back=True,
            supports_schema_open=True,
        )

    @property
    def control_connected(self) -> bool:
        return self._control_connected

    async def start(self) -> None:
        self._control_connected = True
        with contextlib.suppress(Exception):
            self._display_size = await asyncio.to_thread(query_android_display_size, self.serial, self.adb_path)

    async def stop(self) -> None:
        self._control_connected = False
        self.ring.close()

    def get_latest_frame(self) -> DeviceFrame | None:
        return self.ring.get_latest()

    def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None:
        return self.ring.get_frame_ago(delta_ms)

    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None:
        if not self._control_connected:
            return None
        latest = self.ring.get_latest()
        if latest is not None and latest.seq > after_seq:
            return latest
        try:
            return await asyncio.wait_for(
                self.capture_screen_frame(seq=after_seq + 1, max_edge=self.max_edge, quality=self.jpeg_quality),
                timeout=max(0.05, timeout_ms / 1000.0),
            )
        except (TimeoutError, RuntimeError, OSError, subprocess.SubprocessError):
            return None

    async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> DeviceFrame:
        fr = await asyncio.to_thread(
            capture_android_screen,
            serial=self.serial,
            adb_path=self.adb_path,
            seq=seq,
            max_edge=max_edge,
            jpeg_quality=quality,
        )
        dims = parse_jpeg_dimensions(fr.jpeg_bytes) or (fr.width, fr.height)
        return self.ring.push(jpeg_bytes=fr.jpeg_bytes, width=dims[0], height=dims[1], source="adb-screencap")

    async def _scaled_xy(self, nx: float, ny: float) -> tuple[float, float]:
        cx, cy = max(0.0, min(1.0, float(nx))), max(0.0, min(1.0, float(ny)))
        if self.coord_space != "pixel":
            return cx * 1000.0, cy * 1000.0
        if (latest := self.get_latest_frame()) is not None and latest.width > 0 and latest.height > 0:
            return cx * latest.width, cy * latest.height
        dims = self._display_size or _DEVICE_DIMENSIONS.get(self.serial)
        return (cx * dims[0], cy * dims[1]) if (dims and dims[0] > 0 and dims[1] > 0) else (cx * 1080.0, cy * 2400.0)

    async def _exec(self, verb: str, args: dict[str, Any], raw: str) -> ControlResult:
        r = await self.execute(ActionCommand(verb=verb, args=args, raw=raw), self.get_latest_frame())
        return ControlResult(r.ok, r.error, r.elapsed_ms)

    async def _press(self, key: str) -> ControlResult:
        return await self._exec("press", {"keys": [key]}, f"press {key}")

    async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult:
        x, y = await self._scaled_xy(nx, ny)
        v = "right_click" if hold_ms >= 500 else "click"
        return await self._exec(v, {"x": x, "y": y}, f"{v} {x:.0f} {y:.0f}")

    async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult:
        del duration_ms
        (x1, y1), (x2, y2) = await self._scaled_xy(nx1, ny1), await self._scaled_xy(nx2, ny2)
        return await self._exec("drag", {"x1": x1, "y1": y1, "x2": x2, "y2": y2}, f"drag {x1:.0f} {y1:.0f} {x2:.0f} {y2:.0f}")

    async def back(self) -> ControlResult:
        return await self._press("back")

    async def home(self) -> ControlResult:
        return await self._press("home")

    async def press_enter(self) -> ControlResult:
        return await self._press("enter")

    async def type_text(self, text: str) -> ControlResult:
        return await self._exec("type", {"text": text}, f'type "{text}"')

    async def clear_text(self, count: int = 20) -> ControlResult:
        t0 = time.perf_counter()
        await self._press("move_end")
        for _ in range(max(1, min(64, int(count)))):
            if not (r := await self._press("backspace")).ok:
                return r
        return ControlResult(True, elapsed_ms=(time.perf_counter() - t0) * 1000.0)

    async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult:
        del restart
        v, text = ("open_url", schema) if schema else ("open_app", package_name)
        return await self._exec(v, {"text": text}, f'{v} "{text}"')

    async def execute(self, cmd: ActionCommand, frame: ScreenFrame | None = None) -> ActionResult:
        verb = cmd.verb.strip().lower()
        if verb == "long_press":
            cmd = ActionCommand("right_click", {"x": cmd.args["x"], "y": cmd.args["y"]}, cmd.raw)
        elif verb in ("clear_text", "relaunch") or (verb == "swipe" and cmd.args.get("direction")):
            if verb == "clear_text":
                ctrl = await self.clear_text(int(cmd.args.get("count", 24)))
            elif verb == "relaunch":
                pkg = str(cmd.args.get("package_name") or cmd.args.get("text") or "").strip()
                ctrl = await self.open_app(pkg, restart=True) if pkg else ControlResult(False, "Missing package_name")
            else:
                ctrl = await self.swipe(*DIRECTION_SWIPES.get(str(cmd.args["direction"]).lower(), DIRECTION_SWIPES["right"]))
            return ActionResult(cmd, ctrl.ok, ctrl.error, ctrl.elapsed_ms)
        return await self._executor.execute(cmd, frame or self.get_latest_frame())

    async def start_recording(self, output_path: str) -> bool:
        del output_path
        return False

    async def stop_recording(self) -> str | None:
        return None
