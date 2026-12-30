import { useEffect, useRef, useState } from "react";

export interface FormatDurationOptions {
  padMinutesSec?: boolean;
}

export function formatDurationMs(
  ms?: number | null,
  options?: FormatDurationOptions,
): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  let mins = Math.floor(sec / 60),
    rem = Math.round(sec % 60);
  if (rem >= 60) {
    mins += 1;
    rem = 0;
  }
  return `${mins}m ${options?.padMinutesSec ? String(rem).padStart(2, "0") : String(rem)}s`;
}

export function formatElapsedSec(sec: number): string {
  const c = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  return c < 60 ? `${c}s` : `${Math.floor(c / 60)}m ${String(c % 60).padStart(2, "0")}s`;
}

export function useLiveElapsedSec(isActive: boolean, startedAtMs?: number | null): number | null {
  const fallbackRef = useRef<number | null>(null);
  if (isActive && fallbackRef.current === null) fallbackRef.current = Date.now();
  else if (!isActive) fallbackRef.current = null;
  const origin =
    typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0
      ? startedAtMs
      : fallbackRef.current;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!isActive || origin == null) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isActive, origin]);
  return isActive && origin != null ? Math.max(0, (nowMs - origin) / 1000) : null;
}
