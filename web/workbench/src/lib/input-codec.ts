import {
  BINARY_INPUT,
  decodeBinaryTextPacket,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTextPacket,
  encodeBinaryTouchPacket,
  type BinaryTouchAction,
} from "@anyscreendive/protocol/framing";
import type { DeviceInputEvent } from "@anyscreendive/protocol/osp";

export {
  BINARY_INPUT,
  decodeBinaryTextPacket,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTextPacket,
  encodeBinaryTouchPacket,
};
export type { BinaryTouchAction, DeviceInputEvent };

export const SYSTEM_KEYCODES = {
  HOME: 3,
  BACK: 4,
  ENTER: 66,
  DEL: 67,
  ESCAPE: 111,
  APP_SWITCH: 187,
} as const;

export interface ClientRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface LetterboxRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MappedPoint {
  readonly nx: number;
  readonly ny: number;
  readonly inside: boolean;
}

export interface TrackedTouchEvent {
  readonly action: BinaryTouchAction;
  readonly nx: number;
  readonly ny: number;
  readonly pointerId: number;
}

export const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

const clampEven = (value: number, min: number, max: number): number => {
  const safe = Number.isFinite(value) ? value : min;
  const clamped = Math.max(min, Math.min(max, Math.round(safe)));
  return clamped % 2 === 0 ? clamped : clamped === max ? clamped - 1 : clamped + 1;
};

export function computeFitWindowSize(containerWidth: number, containerHeight: number): { width: number; height: number } {
  return {
    width: clampEven(containerWidth, 640, 3840),
    height: clampEven(containerHeight, 360, 2160),
  };
}

const toOwnedBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

export const encodeTouchPacket = (action: BinaryTouchAction, nx: number, ny: number): ArrayBuffer =>
  toOwnedBuffer(encodeBinaryTouchPacket(action, nx, ny));

export const encodeScrollPacket = (nx: number, ny: number, deltaX: number, deltaY: number): ArrayBuffer =>
  toOwnedBuffer(encodeBinaryScrollPacket(nx, ny, deltaX, deltaY));

export const encodeTextPacket = (text: string): ArrayBuffer =>
  toOwnedBuffer(encodeBinaryTextPacket(text));

export const encodeKeyPacket = (keycode: number): ArrayBuffer =>
  toOwnedBuffer(encodeBinaryKeyPacket(keycode));

export function encodeRequestKeyframeControl(): string {
  return JSON.stringify({ type: "request_keyframe" });
}

export interface StableViewportSizeSources {
  readonly logicalWidth?: number | null;
  readonly logicalHeight?: number | null;
  readonly nativeWidth?: number | null;
  readonly nativeHeight?: number | null;
  readonly frameWidth?: number | null;
  readonly frameHeight?: number | null;
}

/** Resolves stable layout/pointer aspect dimensions: logical viewport first, then native, then frame dims. */
export function resolveStableViewportSize(
  sources: StableViewportSizeSources,
  fallback: { readonly width: number; readonly height: number } = { width: 16, height: 9 },
): { width: number; height: number } {
  const pick = (w: unknown, h: unknown): { width: number; height: number } | null => {
    const nw = Number(w);
    const nh = Number(h);
    return Number.isFinite(nw) && nw > 0 && Number.isFinite(nh) && nh > 0 ? { width: nw, height: nh } : null;
  };
  return (
    pick(sources.logicalWidth, sources.logicalHeight) ??
    pick(sources.nativeWidth, sources.nativeHeight) ??
    pick(sources.frameWidth, sources.frameHeight) ?? { width: fallback.width, height: fallback.height }
  );
}

export function computeLetterboxRect(
  containerW: number,
  containerH: number,
  contentW: number,
  contentH: number,
): LetterboxRect {
  if (containerW <= 0 || containerH <= 0) return { x: 0, y: 0, width: 0, height: 0 };
  if (contentW <= 0 || contentH <= 0) return { x: 0, y: 0, width: containerW, height: containerH };
  const scale = Math.min(containerW / contentW, containerH / contentH);
  const width = contentW * scale;
  const height = contentH * scale;
  return { x: (containerW - width) / 2, y: (containerH - height) / 2, width, height };
}

export function mapClientPointToNormalized(
  clientX: number,
  clientY: number,
  bounds: ClientRectLike,
  contentW: number,
  contentH: number,
  clamp = true,
): MappedPoint | null {
  const rect = computeLetterboxRect(bounds.width, bounds.height, contentW, contentH);
  if (rect.width <= 0 || rect.height <= 0) return null;
  const nx = (clientX - bounds.left - rect.x) / rect.width;
  const ny = (clientY - bounds.top - rect.y) / rect.height;
  const inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1;
  return clamp ? { nx: clamp01(nx), ny: clamp01(ny), inside } : { nx, ny, inside };
}

export function extractModifiers(e: {
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
}): Array<"ctrl" | "alt" | "shift" | "meta"> {
  const out: Array<"ctrl" | "alt" | "shift" | "meta"> = [];
  if (e.ctrlKey) out.push("ctrl");
  if (e.altKey) out.push("alt");
  if (e.shiftKey) out.push("shift");
  if (e.metaKey) out.push("meta");
  return out;
}

export class ActivePointerTracker {
  private readonly active = new Map<number, { nx: number; ny: number }>();

  pointerDown(pointerId: number, nx: number, ny: number): TrackedTouchEvent {
    const p = { nx: clamp01(nx), ny: clamp01(ny) };
    this.active.set(pointerId, p);
    return { action: BINARY_INPUT.TOUCH_ACTION_DOWN, ...p, pointerId };
  }

  pointerMove(pointerId: number, nx: number, ny: number): TrackedTouchEvent | null {
    if (!this.active.has(pointerId)) return null;
    const p = { nx: clamp01(nx), ny: clamp01(ny) };
    this.active.set(pointerId, p);
    return { action: BINARY_INPUT.TOUCH_ACTION_MOVE, ...p, pointerId };
  }

  pointerUp(pointerId: number, nx?: number, ny?: number): TrackedTouchEvent | null {
    const prev = this.active.get(pointerId);
    if (!prev) return null;
    this.active.delete(pointerId);
    return {
      action: BINARY_INPUT.TOUCH_ACTION_UP,
      nx: nx !== undefined ? clamp01(nx) : prev.nx,
      ny: ny !== undefined ? clamp01(ny) : prev.ny,
      pointerId,
    };
  }

  releaseAll(): TrackedTouchEvent[] {
    const out = Array.from(this.active, ([pointerId, p]) => ({
      action: BINARY_INPUT.TOUCH_ACTION_UP,
      ...p,
      pointerId,
    }));
    this.active.clear();
    return out;
  }
}
