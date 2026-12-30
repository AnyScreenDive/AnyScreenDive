import type { DeviceInputEvent } from "@anyscreendive/protocol";

export type InputModifier = "ctrl" | "alt" | "shift" | "meta";

export type MappedCdpCommand =
  | { readonly kind: "cdp"; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly kind: "history_back" }
  | { readonly kind: "clipboard"; readonly text: string; readonly paste: boolean }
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

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function modifiersBitmask(modifiers?: readonly InputModifier[]): number {
  let mask = 0;
  if (!modifiers) return mask;
  for (const mod of modifiers) {
    if (mod === "alt") mask |= 1;
    else if (mod === "ctrl") mask |= 2;
    else if (mod === "meta") mask |= 4;
    else if (mod === "shift") mask |= 8;
  }
  return mask;
}

function keyMeta(key: string): { key: string; code: string; vk: number; text?: string } {
  const known = KEY_INFO[key];
  if (known) return { key: key === "Space" ? " " : key, ...known };
  if (/^F([1-9]|1[0-2])$/.test(key)) return { key, code: key, vk: 111 + Number(key.slice(1)) };
  if (key.length === 1) {
    const ch = key.charCodeAt(0);
    if (/[a-zA-Z]/.test(key)) {
      const upper = key.toUpperCase();
      return { key, code: `Key${upper}`, vk: upper.charCodeAt(0), text: key };
    }
    if (/[0-9]/.test(key)) return { key, code: `Digit${key}`, vk: ch, text: key };
    return { key, code: "", vk: ch, text: key };
  }
  return { key, code: key, vk: 0 };
}

function keyDownUpParams(
  type: "keyDown" | "keyUp",
  meta: { key: string; code: string; vk: number; text?: string },
  modifiers: number,
): Record<string, unknown> {
  const hasAccel = (modifiers & (1 | 2 | 4)) !== 0;
  const emitText = type === "keyDown" && !hasAccel && meta.text ? meta.text : undefined;
  return {
    type,
    key: meta.key,
    modifiers,
    ...(meta.code ? { code: meta.code } : {}),
    ...(meta.vk > 0 ? { windowsVirtualKeyCode: meta.vk, nativeVirtualKeyCode: meta.vk } : {}),
    ...(emitText ? { text: emitText, unmodifiedText: emitText } : {}),
  };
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
      const x = clamp01(event.x) * w;
      const y = clamp01(event.y) * h;
      if (event.action === "move" || event.action === "hover") {
        return [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x, y, button: "none", modifiers: 0 } }];
      }
      return [
        {
          kind: "cdp",
          method: "Input.dispatchMouseEvent",
          params: {
            type: event.action === "down" ? "mousePressed" : "mouseReleased",
            x,
            y,
            button: event.button ?? "left",
            clickCount: 1,
            modifiers: 0,
          },
        },
      ];
    }
    case "scroll":
      return [
        {
          kind: "cdp",
          method: "Input.dispatchMouseEvent",
          params: {
            type: "mouseWheel",
            x: clamp01(event.x) * w,
            y: clamp01(event.y) * h,
            deltaX: Number.isFinite(event.deltaX) ? event.deltaX : 0,
            deltaY: Number.isFinite(event.deltaY) ? event.deltaY : 0,
          },
        },
      ];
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
    case "system_key":
      if (event.key === "back") return [{ kind: "history_back" }];
      if (event.key === "enter") return mapDeviceInputToCdp({ type: "key", key: "Enter", action: "press" }, w, h);
      if (event.key === "escape") return mapDeviceInputToCdp({ type: "key", key: "Escape", action: "press" }, w, h);
      if (event.key === "backspace") return mapDeviceInputToCdp({ type: "key", key: "Backspace", action: "press" }, w, h);
      return [{ kind: "noop" }];
    case "clipboard":
      return [{ kind: "clipboard", text: event.text, paste: event.paste !== false }];
  }
}

export function mapBinaryKeycodeToEvent(keycode: number): DeviceInputEvent | null {
  if (keycode === 66) return { type: "system_key", key: "enter" };
  if (keycode === 67) return { type: "system_key", key: "backspace" };
  if (keycode === 4) return { type: "system_key", key: "back" };
  if (keycode === 111) return { type: "system_key", key: "escape" };
  return null;
}
