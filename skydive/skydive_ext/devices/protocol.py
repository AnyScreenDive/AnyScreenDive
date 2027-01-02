"""Frozen device backend contracts shared across transports, tools, and runner."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, runtime_checkable

from skydive_agent.types import ActionCommand, ActionResult, ScreenFrame

DevicePlatform = Literal["android", "ios", "harmony", "macos", "desktop", "web"]


class ScreenCaptureEmptyError(RuntimeError, ValueError):
    """Raised when a screenshot endpoint explicitly reports an empty capture payload.

    Subclasses ``ValueError`` alongside ``RuntimeError`` so callers guarding empty/invalid
    frame payloads with ``except ValueError`` remain compatible.
    """

    error_code: str = "SCREEN_CAPTURE_EMPTY"

    def __init__(self, message: str = "SCREEN_CAPTURE_EMPTY", *, error_code: str = "SCREEN_CAPTURE_EMPTY") -> None:
        super().__init__(message)
        self.error_code = error_code


@dataclass(frozen=True)
class ControlResult:
    ok: bool
    error: str | None = None
    elapsed_ms: float = 0.0
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class DeviceCapabilities:
    platform: DevicePlatform
    codecs: tuple[str, ...] = ("jpeg",)
    inputs: tuple[str, ...] = ("touch", "mouse", "keyboard", "system_keys")
    supports_recording: bool = False
    supports_schema_open: bool = False
    supports_hardware_back: bool = False
    supports_clipboard_text: bool = False
    supports_system_alert: bool = False
    native_width: int = 0
    native_height: int = 0
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class DeviceLease:
    platform: DevicePlatform
    serial: str
    lease_id: str | None = None
    endpoint: str = ""
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class DeviceFrame(ScreenFrame):
    rgb: bytes | None = None
    frame_hash: str | None = None
    source: str = "stream"
    meta: dict[str, Any] = field(default_factory=dict)
    motion_rgb: bytes | None = None
    motion_width: int = 0
    motion_height: int = 0
    mono_ts: float = 0.0

    def to_screen_frame(self) -> ScreenFrame:
        return ScreenFrame(
            self.jpeg_bytes,
            self.width,
            self.height,
            self.seq,
            self.ts,
            self.mime_type,
            self.saved_path,
            display_bounds=self.display_bounds,
            display_id=self.display_id,
        )


def frame_ago(recent: Sequence[DeviceFrame], delta_ms: float = 120.0) -> DeviceFrame | None:
    if not recent:
        return None
    target = recent[-1].ts - (delta_ms / 1000.0)
    return next((f for f in reversed(recent) if f.ts <= target), recent[0])


def extract_frame_target_meta(frame: Any) -> tuple[int | None, str | None]:
    """Read ``(target_generation, target_id)`` from frame attributes or ``frame.meta``."""
    if frame is None:
        return None, None
    meta = getattr(frame, "meta", None)
    meta_map = meta if isinstance(meta, Mapping) else None
    raw_gen = getattr(frame, "target_generation", None)
    if raw_gen is None and meta_map is not None:
        raw_gen = meta_map.get("target_generation")
        if raw_gen is None:
            raw_gen = meta_map.get("generation")
    gen: int | None = None
    if raw_gen is not None and not isinstance(raw_gen, bool):
        try:
            gen = int(raw_gen)
        except (TypeError, ValueError):
            gen = None
    raw_tid = getattr(frame, "target_id", None)
    if not raw_tid and meta_map is not None:
        raw_tid = meta_map.get("target_id")
    tid = str(raw_tid).strip() if raw_tid else None
    return gen, tid


@runtime_checkable
class TargetGenerationAware(Protocol):
    @property
    def active_target_generation(self) -> int: ...
    @property
    def active_target_id(self) -> str: ...


def normalize_foreground_state(raw: Any) -> dict[str, Any] | None:
    """Normalize an OSP foreground payload into objective fields or ``None``."""
    if not isinstance(raw, Mapping):
        return None
    pkg = str(raw.get("packageName") or raw.get("package") or "").strip()
    if not pkg:
        return None
    raw_act = raw.get("activity")
    act = str(raw_act).strip() if isinstance(raw_act, str) and raw_act.strip() else None

    def _opt_bool(*keys: str) -> bool | None:
        for key in keys:
            if key in raw and isinstance(raw[key], bool):
                return raw[key]
        return None

    return {
        "packageName": pkg,
        "activity": act,
        "isKeyguardShowing": _opt_bool("isKeyguardShowing", "is_keyguard_showing"),
        "isSecureWindow": _opt_bool("isSecureWindow", "is_secure_window"),
        "imeShown": _opt_bool("imeShown", "ime_shown"),
    }


@dataclass
class ForegroundTracker:
    """Pure tracker emitting ``[Foreground changed: prev -> next]`` only on real transitions."""

    current_package: str = ""
    transitions: list[str] = field(default_factory=list)
    events: list[str] = field(default_factory=list)
    on_change: Callable[[str, str, str], None] | None = field(default=None, repr=False, compare=False)

    def observe(self, package_name: str | Mapping[str, Any] | None) -> str:
        raw = package_name.get("packageName") if isinstance(package_name, Mapping) else package_name
        next_pkg = str(raw or "").strip()
        if not next_pkg:
            return ""
        prev_pkg = self.current_package
        if next_pkg not in self.transitions:
            self.transitions.append(next_pkg)
        if prev_pkg == next_pkg:
            return ""
        self.current_package = next_pkg
        if prev_pkg:
            note = f"[Foreground changed: {prev_pkg} -> {next_pkg}]"
            self.events.append(note)
            if self.on_change is not None:
                self.on_change(note, prev_pkg, next_pkg)
            return note
        return ""


@runtime_checkable
class ForegroundAppAware(Protocol):
    def get_foreground_app(self) -> dict[str, Any] | None: ...


@runtime_checkable
class SystemAlertAware(Protocol):
    async def inspect_system_alert(self, *, reason: str = "manual", timeout_s: float = 5.0) -> dict[str, Any]: ...
    async def dismiss_system_alert(
        self,
        *,
        button: str | None = None,
        expected_alert_text: str | None = None,
        reason: str = "manual",
        timeout_s: float = 5.0,
    ) -> dict[str, Any]: ...
    def consume_observed_alert(self) -> dict[str, Any] | None: ...


@runtime_checkable
class DeviceBackend(Protocol):
    platform: DevicePlatform
    serial: str

    @property
    def control_connected(self) -> bool: ...
    async def start(self) -> None: ...
    async def stop(self) -> None: ...
    def get_latest_frame(self) -> DeviceFrame | None: ...
    def get_frame_ago(self, delta_ms: float) -> DeviceFrame | None: ...
    async def wait_for_frame(self, after_seq: int, timeout_ms: int = 2000) -> DeviceFrame | None: ...
    async def capture_screen_frame(self, seq: int = 0, max_edge: int = 1470, quality: int = 65) -> ScreenFrame: ...
    async def tap(self, nx: float, ny: float, hold_ms: int = 80) -> ControlResult: ...
    async def swipe(self, nx1: float, ny1: float, nx2: float, ny2: float, duration_ms: int = 300) -> ControlResult: ...
    async def back(self) -> ControlResult: ...
    async def home(self) -> ControlResult: ...
    async def press_enter(self) -> ControlResult: ...
    async def type_text(self, text: str) -> ControlResult: ...
    async def clear_text(self, count: int = 20) -> ControlResult: ...
    async def open_app(self, package_name: str, restart: bool = False, schema: str | None = None) -> ControlResult: ...
    async def execute(self, cmd: ActionCommand, frame: ScreenFrame | None = None) -> ActionResult: ...
    async def start_recording(self, output_path: str) -> bool: ...
    async def stop_recording(self) -> str | None: ...
