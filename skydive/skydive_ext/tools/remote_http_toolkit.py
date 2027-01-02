"""Remote HTTP JSON-RPC AppToolkit speaking OSP v1 tool primitives."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Callable, Sequence
from typing import Any
from urllib.parse import quote

import httpx

from skydive_ext.devices._feedback import build_core_ssl_context
from skydive_ext.devices.protocol import DeviceBackend
from skydive_ext.engine.credentials import resolve_http_proxy, sanitize_no_proxy
from skydive_ext.tools.protocol import (
    ToolkitSpec,
    ToolResult,
    ToolSpec,
    clamp_tool_timeout_ms,
    resolve_tool_by_role,
    tool_accepts_screen_size,
)


def should_retry_tool(spec: ToolSpec | None) -> bool:
    """Only ``readOnly`` or ``idempotent`` tools may be retried after transient failure/timeout."""
    return bool(spec is not None and (spec.read_only or spec.idempotent))


def tool_http_timeout_s(spec: ToolSpec | None) -> float:
    """Client HTTP timeout equals ``timeoutMs + 5000 ms`` safety margin."""
    ms = clamp_tool_timeout_ms(spec.timeout_ms if spec is not None else None)
    return (ms / 1000.0) + 5.0


def build_device_tools_url(base_url: str, plugin_id: str, device_id: str) -> str:
    root = base_url.rstrip("/")
    return f"{root}/api/v1/devices/{quote(plugin_id, safe='')}/{quote(device_id, safe='')}/tools"


def build_tool_call_url(base_url: str, plugin_id: str, device_id: str, toolkit_id: str, tool_name: str) -> str:
    base = build_device_tools_url(base_url, plugin_id, device_id)
    return f"{base}/{quote(toolkit_id, safe='')}/{quote(tool_name, safe='')}"


def extract_ledger_entries(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, dict):
        return []
    raw = data.get("ledger_entries")
    if not isinstance(raw, list):
        return []
    return [dict(item) for item in raw if isinstance(item, dict)]


def tool_is_write_action(spec: ToolSpec | None) -> bool:
    return True if spec is None else bool(spec.is_write_action)


class WriteActionLatch:
    """Monotonic latch recording write-action tool invocations (explicit ``writeAction`` aware)."""

    def __init__(self, initial: bool = False) -> None:
        self._latched: bool = bool(initial)
        self._attempted_tools: list[str] = []

    @property
    def has_write_action(self) -> bool:
        return self._latched

    @property
    def attempted_write_tools(self) -> tuple[str, ...]:
        return tuple(self._attempted_tools)

    def record_attempt(self, spec: ToolSpec | None, fallback_name: str = "") -> bool:
        """Record a write-action tool invocation (pre-dispatch safety latch / direct test helper)."""
        if tool_is_write_action(spec):
            self._latched = True
            name = (spec.name if spec is not None else fallback_name).strip()
            if name and name not in self._attempted_tools:
                self._attempted_tools.append(name)
        return self._latched

    def record_executed(self, spec: ToolSpec | None, fallback_name: str = "") -> bool:
        """Record a write-action tool only after it actually executed (ok or outcome_unknown)."""
        return self.record_attempt(spec, fallback_name=fallback_name)


def align_locate_elements(data: dict[str, Any], screen_w: int, screen_h: int) -> tuple[list[str], dict[str, Any]]:
    """Bind ``locate_elements`` results to the observation frame pixel space (never native-size fallback)."""
    w, h = max(1, int(screen_w)), max(1, int(screen_h))
    elements = data.get("elements") if isinstance(data.get("elements"), list) else []
    descriptions: list[str] = []
    for element in elements:
        if not isinstance(element, dict):
            continue
        nx, ny = element.get("nx"), element.get("ny")
        fx_raw, fy_raw = element.get("fx"), element.get("fy")
        if (
            isinstance(nx, (int, float)) and not isinstance(nx, bool)
            and isinstance(ny, (int, float)) and not isinstance(ny, bool)
            and math.isfinite(nx) and math.isfinite(ny)
        ):
            cnx, cny = min(1.0, max(0.0, float(nx))), min(1.0, max(0.0, float(ny)))
            fx, fy = round(cnx * w), round(cny * h)
        elif (
            isinstance(fx_raw, (int, float)) and not isinstance(fx_raw, bool)
            and isinstance(fy_raw, (int, float)) and not isinstance(fy_raw, bool)
            and math.isfinite(fx_raw) and math.isfinite(fy_raw)
        ):
            fx, fy = int(round(float(fx_raw))), int(round(float(fy_raw)))
            cnx, cny = min(1.0, max(0.0, fx / float(w))), min(1.0, max(0.0, fy / float(h)))
        else:
            continue
        element["nx"], element["ny"] = cnx, cny
        element["fx"], element["fy"] = fx, fy
        element["frame_width"], element["frame_height"] = w, h
        tag = str(element.get("tag") or "element")
        text = str(element.get("text") or "")[:60]
        descriptions.append(f"{tag} {text} @({fx},{fy}) [nx={cnx:.4f},ny={cny:.4f},frame={w}x{h}]")
    meta = {"frame_width": w, "frame_height": h, "coordinate_space": "frame_pixels"}
    return descriptions, meta


def _format_tool_params(params: dict[str, Any]) -> str:
    props = params.get("properties") if isinstance(params.get("properties"), dict) else None
    required = set(params.get("required") or ()) if isinstance(params.get("required"), list) else set()
    if props is not None:
        items = []
        for k, spec in props.items():
            typ = spec.get("type", "any") if isinstance(spec, dict) else "any"
            if isinstance(typ, list):
                typ = "|".join(str(x) for x in typ)
            req = "" if k in required else "?"
            items.append(f"{k}{req}: {typ}")
        return ", ".join(items)
    return ", ".join(f"{k}: {v}" if not isinstance(v, dict) else str(k) for k, v in params.items())


class RemoteHttpToolkit:
    """Generic OSP v1 HTTP JSON-RPC toolkit supporting per-tool timeouts and write safety."""

    def __init__(
        self,
        *,
        base_url: str,
        plugin_id: str,
        device_id: str,
        auth_token: str = "",
        core_ca_cert: str | None = None,
        app_id: str = "osp-remote",
        supported_packages: tuple[str, ...] = ("*",),
        toolkits: Sequence[ToolkitSpec] = (),
        on_ledger_entries: Callable[[str, list[dict[str, Any]]], None] | None = None,
        write_latch: WriteActionLatch | None = None,
    ) -> None:
        sanitize_no_proxy()
        self.base_url = base_url.rstrip("/")
        self.plugin_id = plugin_id
        self.device_id = device_id
        self._auth_token = auth_token.strip()
        ssl_ctx = build_core_ssl_context(self.base_url, core_ca_cert)
        self.app_id = app_id
        self.supported_packages = supported_packages
        self._on_ledger_entries = on_ledger_entries
        self._latch = write_latch or WriteActionLatch()
        self._toolkits: list[ToolkitSpec] = list(toolkits)
        self._tools_by_name: dict[str, tuple[ToolkitSpec, ToolSpec]] = {}
        self._rebuild_index()
        self._client = httpx.AsyncClient(
            trust_env=False,
            proxy=resolve_http_proxy(self.base_url),
            timeout=httpx.Timeout(35.0, connect=5.0),
            verify=ssl_ctx if ssl_ctx is not None else True,
        )

    def _headers(self) -> dict[str, str]:
        hdrs = {"Content-Type": "application/json"}
        if self._auth_token:
            hdrs["Authorization"] = f"Bearer {self._auth_token}"
        return hdrs

    def _rebuild_index(self) -> None:
        self._tools_by_name.clear()
        for tk in self._toolkits:
            for spec in tk.tools:
                self._tools_by_name[spec.name] = (tk, spec)

    @property
    def has_write_action(self) -> bool:
        return self._latch.has_write_action

    @property
    def attempted_write_tools(self) -> tuple[str, ...]:
        return self._latch.attempted_write_tools

    @property
    def write_latch(self) -> WriteActionLatch:
        return self._latch

    def load_toolkits_payload(self, payload: dict[str, Any]) -> list[ToolkitSpec]:
        raw_tks = payload.get("toolkits") or ()
        self._toolkits = [ToolkitSpec.from_osp(tk) for tk in raw_tks if isinstance(tk, dict)]
        self._rebuild_index()
        return list(self._toolkits)

    async def fetch_manifest(self, *, timeout_s: float = 5.0) -> list[ToolkitSpec]:
        url = build_device_tools_url(self.base_url, self.plugin_id, self.device_id)
        resp = await self._client.get(url, headers=self._headers(), timeout=timeout_s)
        resp.raise_for_status()
        data = resp.json()
        return self.load_toolkits_payload(data if isinstance(data, dict) else {})

    def list_tools(self) -> list[ToolSpec]:
        return [spec for _, spec in self._tools_by_name.values()]

    def get_tool_spec(self, tool_name: str) -> ToolSpec | None:
        hit = self._tools_by_name.get(tool_name.strip())
        return hit[1] if hit is not None else None

    def is_read_only_tool(self, tool_name: str) -> bool:
        spec = self.get_tool_spec(tool_name)
        return bool(spec.read_only) if spec is not None else False

    def resolve_diagnostic_tool(self, role: str) -> str | None:
        spec = resolve_tool_by_role(self.list_tools(), diagnostic_role=role)
        return spec.name if spec is not None else None

    def resolve_web_fixture_tool(self, role: str) -> str | None:
        spec = resolve_tool_by_role(self.list_tools(), web_fixture_role=role)
        return spec.name if spec is not None else None

    def accepts_screen_size(self, tool_name: str) -> bool:
        return tool_accepts_screen_size(self.get_tool_spec(tool_name), fallback_name=tool_name)

    def splitter_hints(self) -> list[str]:
        hints: list[str] = []
        for tk in self._toolkits:
            hints.extend(tk.splitter_hints)
        return list(dict.fromkeys(hints))

    def setup_tools(self) -> list[ToolSpec]:
        return [spec for _, spec in self._tools_by_name.values() if spec.is_setup_tool]

    def prompt_instructions(self) -> str:
        lines: list[str] = []
        for spec in self.list_tools():
            sig = f"{spec.name}({_format_tool_params(spec.params)})"
            flags = " [read-only]" if spec.read_only else ""
            desc = f": {spec.description}" if spec.description else ""
            lines.append(f"- {sig}{flags}{desc}")
        parts: list[str] = []
        if lines:
            parts.append("\n".join(lines))
        parts.extend(tk.prompt_instructions for tk in self._toolkits if tk.prompt_instructions)
        return "\n".join(parts)

    async def call_remote(
        self,
        tool_name: str,
        args: dict[str, Any],
        device: DeviceBackend | None = None,
        *,
        screen_size: tuple[int, int] | None = None,
    ) -> ToolResult:
        """Invoke a tool directly over OSP v1 HTTP JSON-RPC, bypassing local toolkit dispatch."""
        hit = self._tools_by_name.get(tool_name.strip())
        if hit is None:
            return ToolResult(ok=False, summary=f"Unknown remote tool: {tool_name}", error="UNKNOWN_TOOL")
        tk, spec = hit
        is_write = bool(spec.is_write_action)

        url = build_tool_call_url(self.base_url, self.plugin_id, self.device_id, tk.toolkit_id, spec.name)
        wants_screen_size = tool_accepts_screen_size(spec) or (
            screen_size is not None and spec.accepts_screen_size is not False
        )
        screen_w = screen_h = 0
        if wants_screen_size:
            frame = device.get_latest_frame() if device is not None else None
            is_norm = device is not None and str(getattr(device, "coord_space", "") or "").strip().lower() == "normalized"
            if screen_size is not None and int(screen_size[0]) > 0 and int(screen_size[1]) > 0:
                screen_w, screen_h = int(screen_size[0]), int(screen_size[1])
            elif is_norm:
                screen_w, screen_h = 1000, 1000
            else:
                screen_w = int(frame.width) if frame is not None and frame.width > 0 else 0
                screen_h = int(frame.height) if frame is not None and frame.height > 0 else 0
        gen = getattr(device, "active_target_generation", None) if device is not None else None
        body: dict[str, Any] = {"args": dict(args or {})}
        if screen_w > 0 and screen_h > 0:
            body["screenSize"] = {"width": screen_w, "height": screen_h}
        if isinstance(gen, int) and not isinstance(gen, bool):
            body["generation"] = gen

        timeout_s = tool_http_timeout_s(spec)
        max_attempts = 2 if should_retry_tool(spec) else 1
        last_err: str | None = None
        last_unknown = False
        for attempt in range(max_attempts):
            try:
                resp = await self._client.post(url, headers=self._headers(), json=body, timeout=timeout_s)
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                is_timeout = isinstance(exc, httpx.TimeoutException)
                last_err = "TOOL_TIMEOUT" if is_timeout else f"TRANSPORT_ERROR: {exc}"
                last_unknown = is_timeout and not should_retry_tool(spec)
                if attempt + 1 < max_attempts:
                    await asyncio.sleep(0.25)
                    continue
                if is_write:
                    self._latch.record_executed(spec, fallback_name=tool_name)
                return ToolResult(
                    ok=False,
                    summary=f"Tool {spec.name} failed: {last_err}",
                    error=last_err,
                    fatal=last_unknown,
                    outcome_unknown=last_unknown,
                )

            if resp.status_code in (429, 502, 503, 504) and attempt + 1 < max_attempts:
                await asyncio.sleep(0.25)
                continue

            try:
                payload = resp.json()
            except ValueError:
                payload = {}
            if not isinstance(payload, dict):
                payload = {}
            data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
            if device is not None and callable(apply_meta := getattr(device, "_apply_meta", None)):
                gen_val = (
                    data.get("generation")
                    if isinstance(data.get("generation"), int) and not isinstance(data.get("generation"), bool)
                    else payload.get("generation")
                )
                apply_meta({**payload, **data}, gen_val)
            raw_hint = payload.get("hint")
            hint = raw_hint.strip() if isinstance(raw_hint, str) and raw_hint.strip() else None
            if resp.status_code == 504 or payload.get("outcomeUnknown") is True:
                err_code = str(payload.get("errorCode") or payload.get("error") or "TOOL_TIMEOUT")
                err_msg = str(payload.get("message") or "").strip()
                if is_write:
                    self._latch.record_executed(spec, fallback_name=tool_name)
                return ToolResult(
                    ok=False,
                    summary=str(payload.get("summary") or f"Tool {spec.name} timed out"),
                    data=data,
                    error=f"{err_code}: {err_msg}" if (err_msg and err_msg != err_code) else err_code,
                    fatal=not should_retry_tool(spec),
                    outcome_unknown=True,
                    hint=hint,
                )
            ok = bool(payload.get("ok", 200 <= resp.status_code < 300))
            entries = extract_ledger_entries(data)
            if ok and entries and self._on_ledger_entries is not None:
                self._on_ledger_entries(spec.name, entries)
            summary = str(payload.get("summary") or ("ok" if ok else f"HTTP {resp.status_code}"))
            if ok and (spec.diagnostic_role == "dom_locate" or tool_accepts_screen_size(spec)) and screen_w and screen_h and isinstance(data.get("elements"), list):
                descriptions, space_meta = align_locate_elements(data, screen_w, screen_h)
                data.update(space_meta)
                if descriptions:
                    summary = " | ".join([f"Found {len(data['elements'])} visible element(s) (frame {screen_w}x{screen_h})", *descriptions])[:400]
            if is_write and (ok or bool(payload.get("outcomeUnknown", False))):
                self._latch.record_executed(spec, fallback_name=tool_name)
            err_text: str | None = None
            if not ok:
                msg = str(payload.get("message") or (payload.get("error") if isinstance(payload.get("error"), str) else "") or "").strip()
                code = str(payload.get("errorCode") or payload.get("error") or f"HTTP {resp.status_code}").strip()
                err_text = f"{code}: {msg}" if msg and msg.lower() != code.lower() else code
                if isinstance(data, dict):
                    data.setdefault("error_details", {"errorCode": code, "message": msg, "httpStatus": resp.status_code})
            return ToolResult(
                ok=ok,
                summary=summary,
                data=data,
                error=err_text,
                fatal=bool(payload.get("fatal", False)),
                outcome_unknown=bool(payload.get("outcomeUnknown", False)),
                hint=hint,
            )

        return ToolResult(ok=False, summary=f"Tool {spec.name} failed", error=last_err or "TOOL_ERROR", outcome_unknown=last_unknown)

    async def call(
        self,
        tool_name: str,
        args: dict[str, Any],
        device: DeviceBackend | None = None,
        *,
        screen_size: tuple[int, int] | None = None,
    ) -> ToolResult:
        return await self.call_remote(tool_name, args, device, screen_size=screen_size)

    async def close(self) -> None:
        await self._client.aclose()
