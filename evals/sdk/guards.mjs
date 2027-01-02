/**
 * Shared pure type guards and safe numeric/rounding helpers for the evaluation SDK.
 */

export function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function toNum(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function nonNeg(value) {
  return Math.max(0, num(value));
}

export function roundTo(value, digits) {
  const n = Number.isFinite(value) ? value : 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

export const round2 = (value) => roundTo(value, 2);
export const round4 = (value) => roundTo(value, 4);
export const round6 = (value) => roundTo(value, 6);
