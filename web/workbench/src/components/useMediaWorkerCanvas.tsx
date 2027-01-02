import { useCallback, useEffect, useRef, useState } from "react";
import { encodeRequestKeyframeControl, type DeviceInputEvent } from "../lib/input-codec.ts";
import { buildStreamWsUrl } from "../lib/routes.ts";
import type {
  MainToWorkerMessage,
  MediaDecoderTier,
  MediaTelemetry,
  NavigationMeta,
  WorkerStreamStatus,
  WorkerToMainMessage,
} from "../workers/media-worker.ts";

export const INITIAL_MEDIA_TELEMETRY: MediaTelemetry = {
  fps: 0,
  width: 0,
  height: 0,
  tier: "webcodecs-hw",
  insecureContext: false,
  firstFrameAtMs: null,
  connected: false,
  droppedPFrames: 0,
  decodedFrames: 0,
  dirtyRectTiles: 0,
  renderPath: "offscreen",
  fallbackReason: null,
  streamStatus: null,
};

export interface ViewportVisualCue {
  readonly id: number;
  readonly kind: "tap" | "swipe";
  readonly x: number;
  readonly y: number;
  readonly x2?: number;
  readonly y2?: number;
}

export function VisualCueOverlay({ cues }: { readonly cues: readonly ViewportVisualCue[] }) {
  if (cues.length === 0) return null;
  return (
    <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" aria-hidden="true">
      {cues.map((cue) =>
        cue.kind === "swipe" && typeof cue.x2 === "number" && typeof cue.y2 === "number" ? (
          <div key={cue.id} className="wb-cue-swipe pointer-events-none absolute inset-0">
            <svg className="absolute inset-0 w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none">
              <line
                x1={cue.x * 100}
                y1={cue.y * 100}
                x2={cue.x2 * 100}
                y2={cue.y2 * 100}
                stroke="rgba(255, 255, 255, 0.72)"
                strokeWidth="4.5"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={cue.x * 100}
                y1={cue.y * 100}
                x2={cue.x2 * 100}
                y2={cue.y2 * 100}
                stroke="var(--wb-halo-cyan)"
                strokeWidth="2.5"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            <span
              className="wb-cue-swipe-dot w-2.5 h-2.5 rounded-full bg-wb-halo-cyan"
              style={{ left: `${cue.x * 100}%`, top: `${cue.y * 100}%` }}
            />
            <span
              className="wb-cue-swipe-end w-4 h-4 rounded-full border-2 border-wb-halo-cyan"
              style={{ left: `${cue.x2 * 100}%`, top: `${cue.y2 * 100}%` }}
            />
          </div>
        ) : (
          <div key={cue.id} className="wb-cue-tap" style={{ left: `${cue.x * 100}%`, top: `${cue.y * 100}%` }}>
            <span className="wb-cue-tap-halo absolute w-11 h-11 rounded-full" />
            <span className="wb-cue-tap-ring absolute w-9 h-9 rounded-full border-2 border-wb-halo-cyan" />
            <span className="wb-cue-tap-core absolute w-2.5 h-2.5 rounded-full bg-wb-halo-cyan" />
          </div>
        ),
      )}
    </div>
  );
}

import {
  createAdaptiveScreenshotPump,
  isH264OnlyCodecs,
  isImmediatePumpFallbackReason,
  shouldStartScreenshotPump,
} from "./screenshotPump.ts";

export interface UseMediaWorkerCanvasOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly workerUrl: string;
  readonly initialTier: MediaDecoderTier;
  readonly codecs?: readonly string[];
  readonly onGeneration?: (generation: number, currentUrl?: string, meta?: NavigationMeta) => void;
  readonly onTelemetry?: (telemetry: MediaTelemetry) => void;
  readonly onDispose?: () => void;
}

export interface MediaWorkerCanvasState {
  readonly canvasRef: React.RefObject<HTMLCanvasElement | null>;
  readonly workerRef: React.RefObject<Worker | null>;
  readonly canvasEpoch: number;
  readonly telemetry: MediaTelemetry;
  readonly streamStatus: WorkerStreamStatus | null;
  readonly hasRenderedFrame: boolean;
  readonly errorText: string | null;
  readonly noOffscreen: boolean;
  readonly cues: readonly ViewportVisualCue[];
  readonly sendWorker: (msg: MainToWorkerMessage, transfer?: Transferable[]) => void;
  readonly sendJsonEvent: (event: DeviceInputEvent) => void;
  readonly handleReconnect: () => void;
  readonly requestRefresh: () => void;
  readonly captureScreenshot: () => Promise<Blob | null>;
}

export function useMediaWorkerCanvas({
  pluginId,
  deviceId,
  workerUrl,
  initialTier,
  codecs,
  onGeneration,
  onTelemetry,
  onDispose,
}: UseMediaWorkerCanvasOptions): MediaWorkerCanvasState {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const initializedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const workerRef = useRef<Worker | null>(null);
  const screenshotResolversRef = useRef(new Map<string, (blob: Blob | null, err?: string) => void>());

  const [telemetry, setTelemetry] = useState<MediaTelemetry>(() => ({
    ...INITIAL_MEDIA_TELEMETRY,
    tier: initialTier,
  }));
  const [streamStatus, setStreamStatus] = useState<WorkerStreamStatus | null>(null);
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noOffscreen, setNoOffscreen] = useState(false);
  const [cues, setCues] = useState<ViewportVisualCue[]>([]);
  const cueSeqRef = useRef(0);
  const hasRenderedFrameRef = useRef(false);
  const telemetryConnectedRef = useRef(false);
  const pumpBlobGetterRef = useRef<(() => Blob | null) | null>(null);
  telemetryConnectedRef.current = telemetry.connected;
  const callbacks = useRef({ onGeneration, onTelemetry, onDispose, initialTier, codecs });

  useEffect(() => {
    callbacks.current = { onGeneration, onTelemetry, onDispose, initialTier, codecs };
  }, [onGeneration, onTelemetry, onDispose, initialTier, codecs]);

  const sendWorker = useCallback((msg: MainToWorkerMessage, transfer?: Transferable[]) => {
    workerRef.current?.postMessage(msg, transfer ?? []);
  }, []);

  const sendJsonEvent = useCallback(
    (event: DeviceInputEvent) => {
      sendWorker({ type: "sendControl", message: JSON.stringify(event) });
    },
    [sendWorker],
  );

  const handleReconnect = useCallback(() => {
    setErrorText(null);
    sendWorker({ type: "connect", wsUrl: buildStreamWsUrl(pluginId, deviceId) });
    sendWorker({ type: "sendControl", message: encodeRequestKeyframeControl() });
  }, [pluginId, deviceId, sendWorker]);

  const requestRefresh = useCallback(() => {
    setErrorText(null);
    if (telemetryConnectedRef.current) {
      sendWorker({ type: "sendControl", message: encodeRequestKeyframeControl() });
      return;
    }
    sendWorker({ type: "connect", wsUrl: buildStreamWsUrl(pluginId, deviceId) });
    sendWorker({ type: "sendControl", message: encodeRequestKeyframeControl() });
  }, [pluginId, deviceId, sendWorker]);

  const captureScreenshot = useCallback(async (): Promise<Blob | null> => {
    const requestId = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const blob = await new Promise<Blob | null>((resolve) => {
      screenshotResolversRef.current.set(requestId, (b) => resolve(b));
      sendWorker({ type: "screenshot", requestId });
      window.setTimeout(() => {
        if (screenshotResolversRef.current.has(requestId)) {
          screenshotResolversRef.current.delete(requestId);
          resolve(null);
        }
      }, 4500);
    });
    return blob ?? pumpBlobGetterRef.current?.() ?? null;
  }, [sendWorker]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // React can replay effects on the same node. Canvas ownership is one-way.
    if (initializedCanvasRef.current === canvas) {
      setCanvasEpoch((epoch) => epoch + 1);
      return;
    }
    initializedCanvasRef.current = canvas;
    const cueTimers = new Set<number>();
    const worker = new Worker(workerUrl);
    workerRef.current = worker;
    setCues([]);
    setNoOffscreen(false);
    hasRenderedFrameRef.current = false;
    setHasRenderedFrame(false);
    setStreamStatus(null);
    setTelemetry({ ...INITIAL_MEDIA_TELEMETRY, tier: callbacks.current.initialTier });
    setErrorText(null);

    const readSize = () => {
      const rect = canvas.getBoundingClientRect();
      const cssWidth = rect.width || canvas.clientWidth || 0;
      const cssHeight = rect.height || canvas.clientHeight || 0;
      const dpr =
        typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
          ? window.devicePixelRatio
          : 1;
      return { cssWidth, cssHeight, dpr };
    };
    let mainThreadCanvas = false;
    let lastMainBitmap: ImageBitmap | null = null;
    let pumpOverlayCanvas: HTMLCanvasElement | null = null;
    let wsFrameRendered = false;
    let connectedSinceMs: number | null = null;
    let pumpArmTimer: number | null = null;
    const clearPumpOverlay = () => {
      if (pumpOverlayCanvas) {
        pumpOverlayCanvas.remove();
        pumpOverlayCanvas = null;
      }
    };
    const clearPumpArmTimer = () => {
      if (pumpArmTimer !== null) {
        window.clearTimeout(pumpArmTimer);
        pumpArmTimer = null;
      }
    };
    const paintPumpBitmap = (bitmap: ImageBitmap) => {
      if (wsFrameRendered) {
        bitmap.close();
        return;
      }
      if (mainThreadCanvas) {
        const target = sizeMainThreadCanvas();
        const ctx = target ? canvas.getContext("2d") : null;
        lastMainBitmap?.close();
        lastMainBitmap = bitmap;
        if (target && ctx) ctx.drawImage(bitmap, 0, 0, target.width, target.height);
      } else {
        if (!pumpOverlayCanvas && canvas.parentElement) {
          const ov = document.createElement("canvas");
          ov.dataset.screenshotPump = "true";
          ov.className = "pointer-events-none absolute inset-0 z-[1] w-full h-full object-contain";
          ov.setAttribute("aria-hidden", "true");
          canvas.after(ov);
          pumpOverlayCanvas = ov;
        }
        const ov = pumpOverlayCanvas;
        if (ov) {
          if (ov.width !== bitmap.width || ov.height !== bitmap.height) {
            ov.width = bitmap.width;
            ov.height = bitmap.height;
          }
          const ctx = ov.getContext("2d");
          if (ctx) ctx.drawImage(bitmap, 0, 0);
        }
        bitmap.close();
      }
      setErrorText(null);
      if (!hasRenderedFrameRef.current) {
        hasRenderedFrameRef.current = true;
        setHasRenderedFrame(true);
      }
    };
    const screenshotPump = createAdaptiveScreenshotPump({
      pluginId,
      deviceId,
      onFrame: (bitmap) => paintPumpBitmap(bitmap),
      onStop: () => clearPumpOverlay(),
    });
    pumpBlobGetterRef.current = () => screenshotPump.getLastBlob();
    const syncPumpForTelemetry = (tel: MediaTelemetry) => {
      if (wsFrameRendered || tel.tier !== "jpeg" || !tel.connected) {
        if (!tel.connected) connectedSinceMs = null;
        clearPumpArmTimer();
        screenshotPump.stop();
        return;
      }
      if (connectedSinceMs === null) connectedSinceMs = performance.now();
      const elapsed = performance.now() - connectedSinceMs;
      const activeCodecs = callbacks.current.codecs;
      if (
        shouldStartScreenshotPump({
          tier: tel.tier,
          connected: tel.connected,
          wsFramesRendered: tel.decodedFrames,
          codecs: activeCodecs,
          fallbackReason: tel.fallbackReason,
          elapsedMsSinceConnect: elapsed,
        })
      ) {
        clearPumpArmTimer();
        screenshotPump.start();
        return;
      }
      if (!screenshotPump.isActive() && pumpArmTimer === null && !isH264OnlyCodecs(activeCodecs) && !isImmediatePumpFallbackReason(tel.fallbackReason)) {
        const remaining = Math.max(0, 1_200 - elapsed);
        pumpArmTimer = window.setTimeout(() => {
          pumpArmTimer = null;
          if (!wsFrameRendered) screenshotPump.start();
        }, remaining);
      }
    };
    const sizeKeyOf = (size: { cssWidth: number; cssHeight: number; dpr: number }) =>
      `${Math.round(size.cssWidth * size.dpr)}x${Math.round(size.cssHeight * size.dpr)}@${size.dpr}`;
    const sizeMainThreadCanvas = () => {
      const next = readSize();
      if (next.cssWidth <= 0 || next.cssHeight <= 0) return null;
      const width = Math.max(1, Math.round(next.cssWidth * next.dpr));
      const height = Math.max(1, Math.round(next.cssHeight * next.dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      return { width, height };
    };
    const redrawMainThreadLastFrame = () => {
      if (!mainThreadCanvas) return;
      const target = sizeMainThreadCanvas();
      if (!target || !lastMainBitmap) return;
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.drawImage(lastMainBitmap, 0, 0, target.width, target.height);
    };
    const initialSize = readSize();
    const sizeInit =
      initialSize.cssWidth > 0 && initialSize.cssHeight > 0
        ? { cssWidth: initialSize.cssWidth, cssHeight: initialSize.cssHeight, dpr: initialSize.dpr }
        : {};
    let lastSizeKey = sizeKeyOf(initialSize);
    const postResize = () => {
      const next = readSize();
      if (next.cssWidth <= 0 || next.cssHeight <= 0) return;
      const key = sizeKeyOf(next);
      if (key === lastSizeKey) return;
      lastSizeKey = key;
      worker.postMessage({ type: "resize", cssWidth: next.cssWidth, cssHeight: next.cssHeight, dpr: next.dpr });
      redrawMainThreadLastFrame();
    };
    const resizeAbort = new AbortController();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(postResize) : null;
    ro?.observe(canvas);
    let initialResizeFrame: number | null = null;
    if (!(initialSize.cssWidth > 0 && initialSize.cssHeight > 0)) {
      initialResizeFrame = window.requestAnimationFrame(() => {
        initialResizeFrame = null;
        postResize();
      });
    }
    const watchDpr = () => {
      if (resizeAbort.signal.aborted || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      const dpr = readSize().dpr;
      const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
      mq.addEventListener(
        "change",
        () => {
          postResize();
          watchDpr();
        },
        { once: true, signal: resizeAbort.signal },
      );
    };
    watchDpr();

    const wsUrl = buildStreamWsUrl(pluginId, deviceId);
    let lastDecodedFrames = 0;
    worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMessage>) => {
      const msg = ev.data;
      if (msg.type === "telemetry") {
        setTelemetry(msg.telemetry);
        callbacks.current.onTelemetry?.(msg.telemetry);
        if (msg.telemetry.decodedFrames === 0) {
          lastDecodedFrames = 0;
        } else if (msg.telemetry.decodedFrames > lastDecodedFrames) {
          lastDecodedFrames = msg.telemetry.decodedFrames;
          wsFrameRendered = true;
          clearPumpArmTimer();
          screenshotPump.stop();
          setErrorText(null);
          if (!hasRenderedFrameRef.current) {
            hasRenderedFrameRef.current = true;
            setHasRenderedFrame(true);
          }
        }
        syncPumpForTelemetry(msg.telemetry);
      } else if (msg.type === "streamStatus") {
        setStreamStatus(msg.status);
      } else if (msg.type === "generation") {
        callbacks.current.onGeneration?.(msg.generation, msg.currentUrl, {
          ...(msg.navigatingUrl !== undefined ? { navigatingUrl: msg.navigatingUrl } : {}),
          ...(msg.navigationState !== undefined ? { navigationState: msg.navigationState } : {}),
          ...(msg.navigationError !== undefined ? { navigationError: msg.navigationError } : {}),
        });
      } else if (msg.type === "screenshotResult") {
        const resolver = screenshotResolversRef.current.get(msg.requestId);
        screenshotResolversRef.current.delete(msg.requestId);
        resolver?.(msg.blob, msg.error);
      } else if (msg.type === "frame") {
        if (mainThreadCanvas) {
          const target = sizeMainThreadCanvas();
          const ctx = target ? canvas.getContext("2d") : null;
          lastMainBitmap?.close();
          lastMainBitmap = msg.bitmap;
          if (target && ctx) ctx.drawImage(msg.bitmap, 0, 0, target.width, target.height);
        } else {
          msg.bitmap.close();
        }
      } else if (msg.type === "visualCue") {
        const cue = msg.cue;
        if (typeof cue.nx === "number" && typeof cue.ny === "number") {
          cueSeqRef.current += 1;
          const id = cueSeqRef.current;
          setCues((prev) => [...prev.slice(-5), { id, kind: cue.kind, x: cue.nx, y: cue.ny, x2: cue.nx2, y2: cue.ny2 }]);
          const timer = window.setTimeout(() => {
            cueTimers.delete(timer);
            setCues((prev) => prev.filter((item) => item.id !== id));
          }, cue.kind === "swipe" ? 960 : 820);
          cueTimers.add(timer);
        }
      } else if (msg.type === "error") {
        setErrorText(msg.message);
      }
    });

    if (typeof canvas.transferControlToOffscreen === "function") {
      try {
        const offscreen = canvas.transferControlToOffscreen();
        worker.postMessage({ type: "init", canvas: offscreen, wsUrl, ...sizeInit }, [offscreen]);
      } catch {
        mainThreadCanvas = true;
        setNoOffscreen(true);
        worker.postMessage({ type: "init", canvas: null, wsUrl, ...sizeInit });
      }
    } else {
      mainThreadCanvas = true;
      setNoOffscreen(true);
      worker.postMessage({ type: "init", canvas: null, wsUrl, ...sizeInit });
    }

    return () => {
      resizeAbort.abort();
      if (initialResizeFrame !== null) window.cancelAnimationFrame(initialResizeFrame);
      ro?.disconnect();
      for (const timer of cueTimers) window.clearTimeout(timer);
      clearPumpArmTimer();
      screenshotPump.stop();
      clearPumpOverlay();
      pumpBlobGetterRef.current = null;
      lastMainBitmap?.close();
      lastMainBitmap = null;
      callbacks.current.onDispose?.();
      worker.postMessage({ type: "dispose" });
      worker.terminate();
      workerRef.current = null;
      for (const resolve of screenshotResolversRef.current.values()) resolve(null);
      screenshotResolversRef.current.clear();
    };
  }, [pluginId, deviceId, canvasEpoch, workerUrl]);

  return {
    canvasRef,
    workerRef,
    canvasEpoch,
    telemetry,
    streamStatus,
    hasRenderedFrame,
    errorText,
    noOffscreen,
    cues,
    sendWorker,
    sendJsonEvent,
    handleReconnect,
    requestRefresh,
    captureScreenshot,
  };
}
