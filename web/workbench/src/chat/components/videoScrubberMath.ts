export const INTERACTIVE_SPACE_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [contenteditable="true"], [contenteditable=""]';

const INTERACTIVE_TAG_NAMES = new Set(["BUTTON", "A", "INPUT", "TEXTAREA", "SELECT"]);

export function clampTimeSec(sec: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(sec)) return 0;
  return Math.max(0, Math.min(sec, durationSec));
}

export function computeProgressPct(currentTimeSec: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  return (clampTimeSec(currentTimeSec, durationSec) / durationSec) * 100;
}

export function ratioFromPointer(clientX: number, rectLeft: number, rectWidth: number): number {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(rectLeft) ||
    !Number.isFinite(rectWidth) ||
    rectWidth <= 0
  ) {
    return 0;
  }
  return Math.max(0, Math.min(1, (clientX - rectLeft) / rectWidth));
}

export function resolveScrubKeyTarget(params: {
  key: string;
  shiftKey?: boolean;
  currentTimeSec: number;
  durationSec: number;
}): number | null {
  const { key, shiftKey = false, currentTimeSec, durationSec } = params;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const step = shiftKey ? 5 : 1;
  if (key === "ArrowLeft") return clampTimeSec(currentTimeSec - step, durationSec);
  if (key === "ArrowRight") return clampTimeSec(currentTimeSec + step, durationSec);
  if (key === "Home") return 0;
  if (key === "End") return durationSec;
  return null;
}

export function isSpaceKeyEvent(event: { key?: string; code?: string }): boolean {
  return event.key === " " || event.code === "Space";
}

export function isInteractiveSpaceTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as {
    closest?: (selector: string) => unknown;
    tagName?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  if (typeof candidate.closest === "function") {
    return Boolean(candidate.closest(INTERACTIVE_SPACE_SELECTOR));
  }
  if (typeof candidate.tagName === "string" && INTERACTIVE_TAG_NAMES.has(candidate.tagName.toUpperCase())) {
    return true;
  }
  if (typeof candidate.getAttribute === "function") {
    const role = candidate.getAttribute("role");
    if (role && role.toLowerCase() === "button") return true;
    const editable = candidate.getAttribute("contenteditable");
    if (editable === "true" || editable === "") return true;
  }
  return false;
}
