import type { MediaDecoderTier } from "../workers/media-worker.ts";

const DEFAULT_PUMP_DELAY_MS = 1_200;
const MIN_PUMP_INTERVAL_MS = 180;
const MAX_PUMP_INTERVAL_MS = 400;
const MIN_ERROR_BACKOFF_MS = 600;
const MAX_ERROR_BACKOFF_MS = 1_200;

const IMMEDIATE_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  "sw_codec_unsupported",
  "sw_zero_frame_watchdog",
  "sw_decoder_error",
  "missing_config_on_sw_fallback",
  "videodecoder_unavailable",
  "hw_support_check_failed",
  "sw_support_check_failed",
]);

export function isH264OnlyCodecs(codecs?: readonly string[] | null): boolean {
  if (!Array.isArray(codecs) || codecs.length === 0) return false;
  let hasH264 = false;
  for (const raw of codecs) {
    const c = raw.trim().toLowerCase();
    if (c === "jpeg" || c === "dirty-rect") return false;
    if (c === "h264" || c.startsWith("avc")) hasH264 = true;
  }
  return hasH264;
}

export function isImmediatePumpFallbackReason(reason?: string | null): boolean {
  if (typeof reason !== "string") return false;
  return IMMEDIATE_FALLBACK_REASONS.has(reason.trim().toLowerCase());
}

export interface ScreenshotPumpEligibility {
  readonly tier: MediaDecoderTier;
  readonly connected: boolean;
  readonly wsFramesRendered: number;
  readonly codecs?: readonly string[] | null;
  readonly fallbackReason?: string | null;
  readonly elapsedMsSinceConnect: number;
  readonly delayMs?: number;
}

export function shouldStartScreenshotPump(opts: ScreenshotPumpEligibility): boolean {
  if (opts.tier !== "jpeg" || !opts.connected || opts.wsFramesRendered > 0) return false;
  if (isH264OnlyCodecs(opts.codecs) || isImmediatePumpFallbackReason(opts.fallbackReason)) {
    return true;
  }
  return opts.elapsedMsSinceConnect >= (opts.delayMs ?? DEFAULT_PUMP_DELAY_MS);
}

export function computeAdaptivePumpIntervalMs(fetchElapsedMs: number, ok: boolean): number {
  const safeMs = Number.isFinite(fetchElapsedMs) && fetchElapsedMs >= 0 ? fetchElapsedMs : 0;
  if (!ok) {
    return Math.min(MAX_ERROR_BACKOFF_MS, Math.max(MIN_ERROR_BACKOFF_MS, Math.round(safeMs) + 400));
  }
  return Math.min(MAX_PUMP_INTERVAL_MS, Math.max(MIN_PUMP_INTERVAL_MS, Math.round(safeMs * 0.6)));
}

export function buildDeviceScreenshotPumpUrl(pluginId: string, deviceId: string): string {
  return `/api/v1/devices/${encodeURIComponent(pluginId)}/${encodeURIComponent(deviceId)}/screenshot?maxEdge=1080&quality=65`;
}

function base64ToBlob(dataBase64: string, mimeType: string): Blob | null {
  const clean = dataBase64.trim();
  if (!clean) return null;
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mimeType || "image/jpeg" });
  } catch {
    return null;
  }
}

export async function decodeScreenshotResponseToBlob(
  res: Response,
): Promise<{ readonly blob: Blob | null; readonly stop: boolean }> {
  if (res.status === 401 || res.status === 403) {
    return { blob: null, stop: true };
  }
  if (!res.ok) {
    return { blob: null, stop: false };
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("image/")) {
    const blob = await res.blob().catch(() => null);
    return { blob: blob && blob.size > 0 ? blob : null, stop: false };
  }
  const body = (await res.json().catch(() => null)) as {
    readonly ok?: unknown;
    readonly dataBase64?: unknown;
    readonly mimeType?: unknown;
  } | null;
  if (!body || body.ok === false || typeof body.dataBase64 !== "string") {
    return { blob: null, stop: false };
  }
  const mime = typeof body.mimeType === "string" && body.mimeType.trim() ? body.mimeType.trim() : "image/jpeg";
  return { blob: base64ToBlob(body.dataBase64, mime), stop: false };
}

export interface AdaptiveScreenshotPumpOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly onFrame: (bitmap: ImageBitmap, blob: Blob) => void;
  readonly onStop?: () => void;
}

export interface AdaptiveScreenshotPump {
  start(): void;
  stop(): void;
  isActive(): boolean;
  getLastBlob(): Blob | null;
}

export function createAdaptiveScreenshotPump(opts: AdaptiveScreenshotPumpOptions): AdaptiveScreenshotPump {
  const url = buildDeviceScreenshotPumpUrl(opts.pluginId, opts.deviceId);
  let active = false;
  let inFlight = false;
  let authStopped = false;
  let timer: number | null = null;
  let abortCtrl: AbortController | null = null;
  let lastBlob: Blob | null = null;

  const clearTimer = () => {
    if (timer !== null && typeof window !== "undefined") {
      window.clearTimeout(timer);
    }
    timer = null;
  };

  const scheduleNext = (delayMs: number) => {
    clearTimer();
    if (!active || authStopped || typeof window === "undefined") return;
    if (typeof document !== "undefined" && document.hidden) return;
    timer = window.setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
  };

  const tick = async () => {
    if (!active || inFlight || authStopped) return;
    if (typeof document !== "undefined" && document.hidden) return;
    inFlight = true;
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    let ok = false;
    try {
      const res = await fetch(url, { credentials: "same-origin", signal: ctrl.signal });
      if (!active || ctrl.signal.aborted) return;
      const decoded = await decodeScreenshotResponseToBlob(res);
      if (decoded.stop) {
        authStopped = true;
        stop();
        return;
      }
      if (decoded.blob && typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(decoded.blob);
        if (!active || ctrl.signal.aborted) {
          bitmap.close();
          return;
        }
        lastBlob = decoded.blob;
        ok = true;
        opts.onFrame(bitmap, decoded.blob);
      }
    } catch {
      // Transient network errors or abort during stop; retry with backoff if still active.
    } finally {
      if (abortCtrl === ctrl) abortCtrl = null;
      inFlight = false;
      const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
      if (active && !authStopped) {
        scheduleNext(computeAdaptivePumpIntervalMs(elapsed, ok));
      }
    }
  };

  const onVisibilityChange = () => {
    if (!active || authStopped) return;
    if (typeof document !== "undefined" && document.hidden) {
      clearTimer();
      return;
    }
    if (!inFlight) {
      clearTimer();
      void tick();
    }
  };

  const start = () => {
    if (active || authStopped) return;
    active = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    void tick();
  };

  const stop = () => {
    if (!active && !abortCtrl && timer === null) return;
    active = false;
    clearTimer();
    abortCtrl?.abort();
    abortCtrl = null;
    lastBlob = null;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    opts.onStop?.();
  };

  return {
    start,
    stop,
    isActive: () => active,
    getLastBlob: () => lastBlob,
  };
}
