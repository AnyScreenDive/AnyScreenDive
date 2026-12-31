import { useCallback, useEffect, useRef, useState } from "react";
import { buildStreamWsUrl } from "../lib/routes.ts";
import type { NavigationMeta } from "../workers/media-worker.ts";
import type { ViewportVisualCue } from "./LiveViewportCanvas.tsx";

export type DeviceLiveViewStatus = "ready" | "preparing" | "unavailable" | "unauthorized";

export interface LiveViewProbeClassification {
  readonly nextState: DeviceLiveViewStatus;
  readonly refreshDevices: boolean;
  readonly retry: boolean;
}

const MAX_ERROR_LEN = 240;

export function sanitizeLiveViewError(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ASCII control characters from error strings
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_ERROR_LEN ? `${cleaned.slice(0, MAX_ERROR_LEN)}…` : cleaned;
}

export function initialDeviceLiveViewState(declaredState: string | null | undefined): DeviceLiveViewStatus {
  if (declaredState === "preparing") return "preparing";
  if (declaredState === "unavailable") return "unavailable";
  if (declaredState === "unauthorized") return "unauthorized";
  return "ready";
}

export function classifyLiveViewProbeResponse(
  status: number,
  body?: { preparing?: unknown } | null,
): LiveViewProbeClassification {
  if (status >= 200 && status < 300) {
    return { nextState: "ready", refreshDevices: false, retry: false };
  }
  if (status === 401) {
    return { nextState: "unauthorized", refreshDevices: false, retry: false };
  }
  if (status === 404) {
    return { nextState: "unavailable", refreshDevices: true, retry: false };
  }
  if (status === 503 && body?.preparing === true) {
    return { nextState: "preparing", refreshDevices: false, retry: true };
  }
  return { nextState: "unavailable", refreshDevices: false, retry: false };
}

export function syncLiveViewResolution(
  width: number,
  height: number,
  iframe?: HTMLIFrameElement | null,
): void {
  const evenW = Math.max(2, Math.round(width / 2) * 2);
  const evenH = Math.max(2, Math.round(height / 2) * 2);
  try {
    iframe?.contentWindow?.postMessage(
      { type: "osp:live-view-resize", width: evenW, height: evenH },
      window.location.origin,
    );
  } catch {
    // Ignore if iframe is not ready yet.
  }
}

export interface UseDeviceLiveViewOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly liveViewPath: string | null;
  readonly declaredState: string | null;
  readonly onGeneration?: (generation: number, currentUrl?: string, meta?: NavigationMeta) => void;
  readonly onLiveViewResize?: (width: number, height: number) => void;
  readonly onRefreshDevices?: () => void;
}

export interface UseDeviceLiveViewResult {
  readonly viewState: DeviceLiveViewStatus;
  readonly iframeEpoch: number;
  readonly liveConnected: boolean;
  readonly cues: ViewportVisualCue[];
  readonly retryProbe: () => void;
}

export function useDeviceLiveView(opts: UseDeviceLiveViewOptions): UseDeviceLiveViewResult {
  const { pluginId, deviceId, liveViewPath, declaredState } = opts;
  const [viewState, setViewState] = useState<DeviceLiveViewStatus>(() => initialDeviceLiveViewState(declaredState));
  const [iframeEpoch, setIframeEpoch] = useState(0);
  const [retrySeq, setRetrySeq] = useState(0);
  const [liveConnected, setLiveConnected] = useState(false);
  const [cues, setCues] = useState<ViewportVisualCue[]>([]);

  const viewStateRef = useRef<DeviceLiveViewStatus>(viewState);
  viewStateRef.current = viewState;
  const lastTargetKeyRef = useRef<string>("");
  const cueSeqRef = useRef(0);
  const onGenRef = useRef(opts.onGeneration);
  onGenRef.current = opts.onGeneration;
  const onResizeRef = useRef(opts.onLiveViewResize);
  onResizeRef.current = opts.onLiveViewResize;
  const onRefreshRef = useRef(opts.onRefreshDevices);
  onRefreshRef.current = opts.onRefreshDevices;

  const retryProbe = useCallback(() => {
    setViewState("preparing");
    viewStateRef.current = "preparing";
    setRetrySeq((n) => n + 1);
  }, []);

  useEffect(() => {
    const nextInitial = initialDeviceLiveViewState(declaredState);
    const targetKey = `${pluginId}\0${deviceId}\0${liveViewPath ?? ""}\0${declaredState ?? ""}`;
    if (lastTargetKeyRef.current !== targetKey) {
      lastTargetKeyRef.current = targetKey;
      setViewState(nextInitial);
      viewStateRef.current = nextInitial;
    }
    if (!liveViewPath) return;

    const controller = new AbortController();
    let cancelled = false;
    let timer: number | null = null;

    const runProbe = async () => {
      try {
        const res = await fetch(liveViewPath, { credentials: "same-origin", signal: controller.signal });
        if (cancelled) return;
        let body: { preparing?: unknown } | null = null;
        if (res.status === 503) {
          body = (await res.json().catch(() => null)) as { preparing?: unknown } | null;
          if (cancelled) return;
        } else {
          void res.body?.cancel().catch(() => {});
        }
        const verdict = classifyLiveViewProbeResponse(res.status, body);
        const prev = viewStateRef.current;
        setViewState(verdict.nextState);
        viewStateRef.current = verdict.nextState;
        if (verdict.nextState === "ready" && prev !== "ready") {
          setIframeEpoch((n) => n + 1);
        }
        if (verdict.refreshDevices) {
          onRefreshRef.current?.();
          return;
        }
        if (verdict.retry && !cancelled) {
          timer = window.setTimeout(() => void runProbe(), 2_000);
        }
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
        setViewState("unavailable");
        viewStateRef.current = "unavailable";
      }
    };

    const delayMs = retrySeq === 0 && nextInitial === "preparing" ? 800 : 0;
    timer = window.setTimeout(() => void runProbe(), delayMs);

    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [liveViewPath, declaredState, retrySeq, pluginId, deviceId]);

  useEffect(() => {
    setLiveConnected(false);
    setCues([]);
    if (!liveViewPath || viewState !== "ready") return;

    let closed = false;
    let retryDelayMs = 1_000;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;
    const cueTimers = new Set<number>();

    const connect = () => {
      if (closed) return;
      const socket = new WebSocket(`${buildStreamWsUrl(pluginId, deviceId)}?mode=control`);
      ws = socket;
      socket.addEventListener("open", () => {
        if (closed || ws !== socket) return;
        retryDelayMs = 1_000;
        setLiveConnected(true);
      });
      socket.addEventListener("close", () => {
        if (ws === socket) ws = null;
        if (closed) return;
        setLiveConnected(false);
        const delay = retryDelayMs;
        retryDelayMs = Math.min(4_000, retryDelayMs * 2);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      });
      socket.addEventListener("message", (ev) => {
        if (closed || typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === "generation" && typeof msg.generation === "number") {
            onGenRef.current?.(
              msg.generation,
              typeof msg.currentUrl === "string" ? msg.currentUrl : undefined,
              {
                ...(typeof msg.navigatingUrl === "string" ? { navigatingUrl: msg.navigatingUrl } : {}),
                ...(msg.navigationState === "loading" || msg.navigationState === "idle" || msg.navigationState === "failed"
                  ? { navigationState: msg.navigationState }
                  : {}),
                ...(typeof msg.navigationError === "string" ? { navigationError: msg.navigationError } : {}),
              },
            );
          } else if (
            msg.type === "live_view_resize" &&
            typeof msg.width === "number" &&
            typeof msg.height === "number"
          ) {
            onResizeRef.current?.(msg.width, msg.height);
          } else if (
            msg.type === "visual_cue" &&
            (msg.kind === "tap" || msg.kind === "swipe") &&
            typeof msg.nx === "number" &&
            typeof msg.ny === "number"
          ) {
            cueSeqRef.current += 1;
            const id = cueSeqRef.current;
            setCues((prev) => [
              ...prev.slice(-5),
              {
                id,
                kind: msg.kind as "tap" | "swipe",
                x: msg.nx as number,
                y: msg.ny as number,
                ...(typeof msg.nx2 === "number" ? { x2: msg.nx2 } : {}),
                ...(typeof msg.ny2 === "number" ? { y2: msg.ny2 } : {}),
              },
            ]);
            const timer = window.setTimeout(() => {
              cueTimers.delete(timer);
              setCues((prev) => prev.filter((item) => item.id !== id));
            }, msg.kind === "swipe" ? 860 : 720);
            cueTimers.add(timer);
          }
        } catch {
          // Ignore malformed control payloads.
        }
      });
    };

    connect();
    return () => {
      closed = true;
      setLiveConnected(false);
      setCues([]);
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      for (const timer of cueTimers) window.clearTimeout(timer);
      cueTimers.clear();
      try { ws?.close(1000, "stage_unmount"); } catch {}
      ws = null;
    };
  }, [liveViewPath, viewState, pluginId, deviceId]);

  return { viewState, iframeEpoch, liveConnected, cues, retryProbe };
}
