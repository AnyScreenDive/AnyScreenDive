import type { DeviceInputEvent } from "@anyscreendive/protocol";

export type InputModifier = "ctrl" | "alt" | "shift" | "meta";

export type MappedCdpCommand =
  | { readonly kind: "cdp"; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly kind: "history_back" }
  | { readonly kind: "history_forward" }
  | { readonly kind: "clipboard"; readonly text: string; readonly paste: boolean }
  | { readonly kind: "resize"; readonly width: number; readonly height: number }
  | { readonly kind: "wait"; readonly durationMs: number }
  | { readonly kind: "noop" };

const KEY_INFO: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: "Enter", vk: 13, text: "\r" },
  Escape: { code: "Escape", vk: 27 },
  Backspace: { code: "Backspace", vk: 8 },
  Tab: { code: "Tab", vk: 9, text: "\t" },
  Delete: { code: "Delete", vk: 46 },
  " ": { code: "Space", vk: 32, text: " " },
  Space: { code: "Space", vk: 32, text: " " },
  ArrowUp: { code: "ArrowUp", vk: 38 },
  ArrowDown: { code: "ArrowDown", vk: 40 },
  ArrowLeft: { code: "ArrowLeft", vk: 37 },
  ArrowRight: { code: "ArrowRight", vk: 39 },
  Home: { code: "Home", vk: 36 },
  End: { code: "End", vk: 35 },
  PageUp: { code: "PageUp", vk: 33 },
  PageDown: { code: "PageDown", vk: 34 },
  Insert: { code: "Insert", vk: 45 },
};

const KEY_ALIASES: Record<string, string> = {
  up: "ArrowUp",
  arrowup: "ArrowUp",
  uparrow: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  downarrow: "ArrowDown",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  leftarrow: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  rightarrow: "ArrowRight",
  tab: "Tab",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pgup: "PageUp",
  pagedown: "PageDown",
  pgdn: "PageDown",
  pagedn: "PageDown",
  escape: "Escape",
  esc: "Escape",
  enter: "Enter",
  return: "Enter",
  backspace: "Backspace",
  bksp: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  ins: "Insert",
  space: "Space",
  spacebar: "Space",
};

export function normalizeKeyName(rawKey: string): string {
  const raw = String(rawKey ?? "");
  if (raw === " ") return "Space";
  const trimmed = raw.trim();
  if (trimmed.length === 1) return trimmed;
  const compact = trimmed.toLowerCase().replace(/[\s_-]+/g, "");
  const alias = KEY_ALIASES[compact];
  if (alias) return alias;
  if (/^f([1-9]|1[0-2])$/.test(compact)) return `F${compact.slice(1)}`;
  return trimmed;
}

function isKnownKeyName(key: string): boolean {
  return Boolean(KEY_INFO[key] || /^F([1-9]|1[0-2])$/.test(key) || key.length === 1);
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Maps normalized viewport coordinates (`[0, 1]`) strictly onto CSS logical pixels
 * (`viewportWidth x viewportHeight`), never multiplying by `deviceScaleFactor`.
 */
export function mapNormalizedToCssPoint(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  return {
    x: clamp01(x) * Math.max(1, viewportWidth),
    y: clamp01(y) * Math.max(1, viewportHeight),
  };
}

export const STREAM_MAX_WIDTH = 1920;
export const STREAM_MAX_HEIGHT = 1080;
export const SCREENSHOT_MAX_WIDTH = 2560;
export const SCREENSHOT_MAX_HEIGHT = 1440;

export interface FrameDimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * Chrome-compatible two-step rounding: first derive integer request caps, then
 * compute the actual minimum scale and round to a clip fixed point.
 */
function fitFrameSize(width: number, height: number, capW: number, capH: number): FrameDimensions {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const capScale = Math.min(1, capW / w, capH / h);
  const reqW = Math.max(2, Math.round(w * capScale));
  const reqH = Math.max(2, Math.round(h * capScale));
  const scale = Math.min(1, reqW / w, reqH / h);
  return {
    width: Math.max(2, Math.round(w * scale)),
    height: Math.max(2, Math.round(h * scale)),
  };
}

/** Canonical realtime stream frame dimensions (DIP/CSS pixels, 1920x1080 cap). */
export function computeStreamFrameSize(logicalWidth: number, logicalHeight: number): FrameDimensions {
  return fitFrameSize(logicalWidth, logicalHeight, STREAM_MAX_WIDTH, STREAM_MAX_HEIGHT);
}

/** High-resolution screenshot API dimensions (physical pixels, 2560x1440 cap) and clip fixed point. */
export function computeScreenshotSize(
  logicalWidth: number,
  logicalHeight: number,
  deviceScaleFactor: number,
): FrameDimensions {
  const dsf = deviceScaleFactor === 2 ? 2 : 1;
  return fitFrameSize(logicalWidth * dsf, logicalHeight * dsf, SCREENSHOT_MAX_WIDTH, SCREENSHOT_MAX_HEIGHT);
}

/** Constrains screenshot dimensions so the longest edge never exceeds `maxEdge` (without upscaling). */
export function computeScreenshotTargetSize(
  baseWidth: number,
  baseHeight: number,
  maxEdge?: number,
): FrameDimensions {
  const w = Math.max(2, Math.round(baseWidth));
  const h = Math.max(2, Math.round(baseHeight));
  if (maxEdge === undefined) return { width: w, height: h };
  const cap = Math.max(2, Math.round(maxEdge));
  const longest = Math.max(w, h);
  if (longest <= cap) return { width: w, height: h };
  const scale = cap / longest;
  return {
    width: Math.max(2, Math.round(w * scale)),
    height: Math.max(2, Math.round(h * scale)),
  };
}

/** @deprecated Use computeScreenshotSize for high-resolution screenshots or computeStreamFrameSize for live streams. */
export function computeScreencastSize(
  logicalWidth: number,
  logicalHeight: number,
  deviceScaleFactor: number,
): { maxWidth: number; maxHeight: number } {
  const dims = computeScreenshotSize(logicalWidth, logicalHeight, deviceScaleFactor);
  return { maxWidth: dims.width, maxHeight: dims.height };
}

export function clampViewportSize(width: number, height: number): { width: number; height: number } {
  const w = Number.isFinite(width) ? Math.round(width) : 1920;
  const h = Number.isFinite(height) ? Math.round(height) : 1080;
  return {
    width: Math.min(3840, Math.max(320, w)),
    height: Math.min(2160, Math.max(240, h)),
  };
}

export type LocateCoordSpace = "css" | "frame" | "normalized";

export function resolveLocateQueryCoords(opts: {
  x: number;
  y: number;
  radius: number;
  viewportWidth: number;
  viewportHeight: number;
  frameWidth: number;
  frameHeight: number;
  screenSize?: { readonly width: number; readonly height: number };
  coordSpace?: LocateCoordSpace;
}): { cssX: number; cssY: number; cssRadius: number; resolvedSpace: LocateCoordSpace } {
  const vw = Math.max(1, opts.viewportWidth);
  const vh = Math.max(1, opts.viewportHeight);
  const hasScreenSize = Boolean(opts.screenSize && opts.screenSize.width > 0 && opts.screenSize.height > 0);
  const fw = Math.max(1, hasScreenSize ? opts.screenSize!.width : opts.frameWidth);
  const fh = Math.max(1, hasScreenSize ? opts.screenSize!.height : opts.frameHeight);
  const isNormalized =
    opts.x >= 0 &&
    opts.x <= 1 &&
    opts.y >= 0 &&
    opts.y <= 1 &&
    !(opts.x === 1 && opts.y === 1);
  const inferred: LocateCoordSpace =
    opts.coordSpace ??
    (isNormalized
      ? "normalized"
      : hasScreenSize || opts.x > vw || opts.y > vh
        ? "frame"
        : "css");
  if (inferred === "normalized") {
    return {
      cssX: clamp01(opts.x) * vw,
      cssY: clamp01(opts.y) * vh,
      cssRadius: opts.radius > 0 && opts.radius <= 1 ? Math.max(16, opts.radius * Math.max(vw, vh)) : Math.max(16, opts.radius),
      resolvedSpace: "normalized",
    };
  }
  if (inferred === "frame") {
    const sx = vw / fw;
    const sy = vh / fh;
    return {
      cssX: opts.x * sx,
      cssY: opts.y * sy,
      cssRadius: Math.max(16, opts.radius * Math.min(sx, sy)),
      resolvedSpace: "frame",
    };
  }
  return { cssX: opts.x, cssY: opts.y, cssRadius: Math.max(16, opts.radius), resolvedSpace: "css" };
}

export function modifiersBitmask(modifiers?: readonly InputModifier[]): number {
  let mask = 0;
  if (!modifiers) return mask;
  for (const raw of modifiers) {
    const mod = String(raw).trim().toLowerCase();
    if (mod === "alt" || mod === "option") mask |= 1;
    else if (mod === "ctrl" || mod === "control") mask |= 2;
    else if (mod === "meta" || mod === "cmd" || mod === "command" || mod === "super") mask |= 4;
    else if (mod === "shift") mask |= 8;
  }
  return mask;
}

function keyMeta(key: string): { key: string; code: string; vk: number; text?: string } {
  const canonical = normalizeKeyName(key);
  const known = KEY_INFO[canonical];
  if (known) return { key: canonical === "Space" ? " " : canonical, ...known };
  if (/^F([1-9]|1[0-2])$/.test(canonical)) return { key: canonical, code: canonical, vk: 111 + Number(canonical.slice(1)) };
  if (canonical.length === 1) {
    const ch = canonical.charCodeAt(0);
    if (/[a-zA-Z]/.test(canonical)) {
      const upper = canonical.toUpperCase();
      return { key: canonical, code: `Key${upper}`, vk: upper.charCodeAt(0), text: canonical };
    }
    if (/[0-9]/.test(canonical)) return { key: canonical, code: `Digit${canonical}`, vk: ch, text: canonical };
    return { key: canonical, code: "", vk: ch, text: canonical };
  }
  return { key: canonical, code: canonical, vk: 0 };
}

function resolveEditCommands(key: string, modifiers: number): readonly string[] | undefined {
  const hasCtrlOrMeta = (modifiers & (2 | 4)) !== 0;
  const hasAlt = (modifiers & 1) !== 0;
  const hasShift = (modifiers & 8) !== 0;
  if (!hasCtrlOrMeta || hasAlt) return undefined;
  const lower = key.toLowerCase();
  if (lower === "a" && !hasShift) return ["selectAll"];
  if (lower === "c" && !hasShift) return ["copy"];
  if (lower === "x" && !hasShift) return ["cut"];
  if (lower === "v" && !hasShift) return ["paste"];
  if (lower === "z") return [hasShift ? "redo" : "undo"];
  if (lower === "y" && !hasShift) return ["redo"];
  return undefined;
}

function keyDownUpParams(
  type: "keyDown" | "keyUp",
  meta: { key: string; code: string; vk: number; text?: string },
  modifiers: number,
): Record<string, unknown> {
  const hasAccel = (modifiers & (1 | 2 | 4)) !== 0;
  const emitText = type === "keyDown" && !hasAccel && meta.text ? meta.text : undefined;
  const commands = type === "keyDown" ? resolveEditCommands(meta.key, modifiers) : undefined;
  return {
    type,
    key: meta.key,
    modifiers,
    ...(meta.code ? { code: meta.code } : {}),
    ...(meta.vk > 0 ? { windowsVirtualKeyCode: meta.vk, nativeVirtualKeyCode: meta.vk } : {}),
    ...(emitText ? { text: emitText, unmodifiedText: emitText } : {}),
    ...(commands ? { commands: [...commands] } : {}),
  };
}

function pointerModifiers(event: Extract<DeviceInputEvent, { type: "pointer" }>): number {
  const raw = (event as { readonly modifiers?: readonly InputModifier[] }).modifiers;
  return Array.isArray(raw) ? modifiersBitmask(raw) : 0;
}

/** Maps an OSP v1 `DeviceInputEvent` to ordered CDP commands. */
export function mapDeviceInputToCdp(
  event: DeviceInputEvent,
  viewportWidth: number,
  viewportHeight: number,
): MappedCdpCommand[] {
  const w = Math.max(1, viewportWidth);
  const h = Math.max(1, viewportHeight);
  switch (event.type) {
    case "pointer": {
      const { x, y } = mapNormalizedToCssPoint(event.x, event.y, w, h);
      const modifiers = pointerModifiers(event);
      if (event.action === "move" || event.action === "hover") {
        return [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x, y, button: "none", modifiers } }];
      }
      const button = event.button ?? "left";
      const buttons = event.action === "down" ? (button === "right" ? 2 : button === "middle" ? 4 : 1) : 0;
      return [
        {
          kind: "cdp",
          method: "Input.dispatchMouseEvent",
          params: {
            type: event.action === "down" ? "mousePressed" : "mouseReleased",
            x,
            y,
            button,
            buttons,
            clickCount: 1,
            modifiers,
          },
        },
      ];
    }
    case "scroll": {
      const dx = Number.isFinite(event.deltaX) ? Math.trunc(event.deltaX) : 0;
      const dy = Number.isFinite(event.deltaY) ? Math.trunc(event.deltaY) : 0;
      if (dx === 0 && dy === 0) return [];
      const { x, y } = mapNormalizedToCssPoint(event.x, event.y, w, h);
      return [
        {
          kind: "cdp",
          method: "Input.dispatchMouseEvent",
          params: {
            type: "mouseWheel",
            x,
            y,
            deltaX: dx,
            deltaY: dy,
          },
        },
      ];
    }
    case "text":
      return event.text ? [{ kind: "cdp", method: "Input.insertText", params: { text: event.text } }] : [];
    case "key": {
      const meta = keyMeta(event.key);
      const modifiers = modifiersBitmask(event.modifiers);
      const action = event.action ?? "press";
      if (action === "down") return [{ kind: "cdp", method: "Input.dispatchKeyEvent", params: keyDownUpParams("keyDown", meta, modifiers) }];
      if (action === "up") return [{ kind: "cdp", method: "Input.dispatchKeyEvent", params: keyDownUpParams("keyUp", meta, modifiers) }];
      return [
        { kind: "cdp", method: "Input.dispatchKeyEvent", params: keyDownUpParams("keyDown", meta, modifiers) },
        { kind: "cdp", method: "Input.dispatchKeyEvent", params: keyDownUpParams("keyUp", meta, modifiers) },
      ];
    }
    case "system_key": {
      const sysKey = String(event.key ?? "").trim().toLowerCase();
      if (sysKey === "back") return [{ kind: "history_back" }];
      if (sysKey === "forward") return [{ kind: "history_forward" }];
      if (sysKey === "app_switch") return [{ kind: "noop" }];
      const key = normalizeKeyName(event.key);
      if (!isKnownKeyName(key)) return [{ kind: "noop" }];
      return mapDeviceInputToCdp({ type: "key", key, action: "press" }, w, h);
    }
    case "clipboard":
      return [{ kind: "clipboard", text: event.text, paste: event.paste !== false }];
    case "resize": {
      const clamped = clampViewportSize(event.width, event.height);
      return [{ kind: "resize", width: clamped.width, height: clamped.height }];
    }
    case "wait":
      return event.durationMs > 0 ? [{ kind: "wait", durationMs: event.durationMs }] : [];
  }
}

export function mapBinaryKeycodeToEvent(keycode: number): DeviceInputEvent | null {
  if (keycode === 66) return { type: "system_key", key: "enter" };
  if (keycode === 67) return { type: "system_key", key: "backspace" };
  if (keycode === 4) return { type: "system_key", key: "back" };
  if (keycode === 111) return { type: "system_key", key: "escape" };
  if (keycode === 3) return { type: "system_key", key: "home" };
  if (keycode === 19) return { type: "key", key: "ArrowUp" };
  if (keycode === 20) return { type: "key", key: "ArrowDown" };
  if (keycode === 21) return { type: "key", key: "ArrowLeft" };
  if (keycode === 22) return { type: "key", key: "ArrowRight" };
  if (keycode === 61) return { type: "key", key: "Tab" };
  if (keycode === 92) return { type: "key", key: "PageUp" };
  if (keycode === 93) return { type: "key", key: "PageDown" };
  if (keycode === 112) return { type: "key", key: "Delete" };
  if (keycode === 122) return { type: "key", key: "Home" };
  if (keycode === 123) return { type: "key", key: "End" };
  return null;
}
