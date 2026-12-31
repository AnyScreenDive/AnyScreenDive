import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Camera, ChevronLeft, Circle, CornerDownLeft, Layers, RotateCw, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  ActivePointerTracker,
  BINARY_INPUT,
  computeFitWindowSize,
  encodeRequestKeyframeControl,
  encodeScrollPacket,
  encodeTouchPacket,
  extractModifiers,
  mapClientPointToNormalized,
  type DeviceInputEvent,
} from "../lib/input-codec.ts";
import { buildStreamWsUrl } from "../lib/routes.ts";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { MainToWorkerMessage, MediaDecoderTier, MediaTelemetry, WorkerToMainMessage } from "../workers/media-worker.ts";
import { MacSelect, MacTooltip } from "./ui/MacPrimitives.tsx";

export type ViewportFrameVariant = "auto" | "bare" | "phone" | "display";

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
};

export interface LiveViewportHandle {
  sendControl(event: DeviceInputEvent): void;
  reconnect(): void;
  captureScreenshot(): Promise<Blob | null>;
}

function tierLabel(tier: MediaDecoderTier, t: (key: string, fallback: string) => string): string {
  switch (tier) {
    case "webcodecs-hw":
      return t("viewport.tierHw", "H.264 HW");
    case "webcodecs-sw":
      return t("viewport.tierSw", "H.264 SW");
    case "dirty-rect":
      return t("viewport.tierDirtyRect", "DirtyRect");
    case "jpeg":
      return t("viewport.tierJpeg", "JPEG");
  }
}

/** Computes snug fitted pixel dimensions preserving the stream's real aspect ratio with zero black filler. */
export function useFittedFrameBox(
  containerRef: React.RefObject<HTMLElement | null>,
  aspectWidth: number,
  aspectHeight: number,
  insetX = 0,
  insetY = 0,
): { width: number; height: number } | null {
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ratio = Math.max(0.25, Math.min(4.0, (aspectWidth || 16) / Math.max(1, aspectHeight || 9)));

    const update = () => {
      const availW = Math.max(120, el.clientWidth - insetX);
      const availH = Math.max(120, el.clientHeight - insetY);
      let width = availW;
      let height = width / ratio;
      if (height > availH) {
        height = availH;
        width = height * ratio;
      }
      const next = { width: Math.max(120, Math.floor(width)), height: Math.max(120, Math.floor(height)) };
      setBox((prev) =>
        prev && Math.abs(prev.width - next.width) <= 1 && Math.abs(prev.height - next.height) <= 1
          ? prev
          : next,
      );
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef, aspectWidth, aspectHeight, insetX, insetY]);

  return box;
}

const NAV_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Enter",
  "Escape",
  "Backspace",
  "Tab",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
]);

export interface LiveViewportCanvasProps {
  readonly device: DeviceItemDTO;
  readonly generation?: number | null;
  readonly variant?: ViewportFrameVariant;
  readonly isAIActive?: boolean;
  readonly diveHUD?: ReactNode;
  readonly bottomSlot?: ReactNode;
  readonly onManualInterrupt?: () => void;
  readonly workerUrl?: string;
  readonly className?: string;
  readonly onGeneration?: (generation: number, currentUrl?: string) => void;
  readonly onTelemetry?: (telemetry: MediaTelemetry) => void;
  readonly onHandleReady?: (handle: LiveViewportHandle | null) => void;
}

export function LiveViewportCanvas({
  device,
  generation = null,
  variant = "auto",
  isAIActive = false,
  diveHUD,
  bottomSlot,
  onManualInterrupt,
  workerUrl = "./media-worker.js",
  className,
  onGeneration,
  onTelemetry,
  onHandleReady,
}: LiveViewportCanvasProps) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const initializedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pointerTrackerRef = useRef(new ActivePointerTracker());
  const screenshotResolversRef = useRef(new Map<string, (blob: Blob | null, err?: string) => void>());

  const isDirtyRect = device.capabilities.codecs[0] === "dirty-rect";
  const initialTier: MediaDecoderTier = isDirtyRect
    ? "dirty-rect"
    : device.capabilities.codecs[0] === "jpeg"
      ? "jpeg"
      : "webcodecs-hw";
  const [telemetry, setTelemetry] = useState<MediaTelemetry>(() => ({
    ...INITIAL_MEDIA_TELEMETRY,
    tier: initialTier,
  }));
  const [capturing, setCapturing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noOffscreen, setNoOffscreen] = useState(false);
  const [canvasFocused, setCanvasFocused] = useState(false);
  const [cues, setCues] = useState<Array<{ id: number; kind: "tap" | "swipe"; x: number; y: number; x2?: number; y2?: number }>>([]);
  const cueSeqRef = useRef(0);
  const callbacks = useRef({ onGeneration, onTelemetry, initialTier });
  useEffect(() => {
    callbacks.current = { onGeneration, onTelemetry, initialTier };
  }, [onGeneration, onTelemetry, initialTier]);

  const supportsHover = device.capabilities.inputs.includes("hover");
  const supportsMouse = device.capabilities.inputs.includes("mouse");
  const supportsResize = device.capabilities.inputs.includes("resize");

  const resolvedVariant: Exclude<ViewportFrameVariant, "auto"> =
    variant !== "auto"
      ? variant
      : device.platform.toLowerCase() === "desktop" || isDirtyRect
        ? "display"
        : "phone";

  const supportsSystemKeys =
    resolvedVariant !== "display" &&
    (device.capabilities.inputs.includes("system_keys") || device.platform.toLowerCase() === "android");

  const defaultAspectW = resolvedVariant === "phone" ? 9 : 16;
  const defaultAspectH = resolvedVariant === "phone" ? 19.5 : 9;
  const aspectW = telemetry.width > 0 ? telemetry.width : device.capabilities.nativeWidth || defaultAspectW;
  const aspectH = telemetry.height > 0 ? telemetry.height : device.capabilities.nativeHeight || defaultAspectH;

  const insetX = resolvedVariant === "phone" ? 56 : resolvedVariant === "display" ? 52 : 0;
  const insetY = resolvedVariant === "phone" ? 128 : resolvedVariant === "display" ? 142 : 0;
  const fitted = useFittedFrameBox(stageRef, aspectW, aspectH, insetX, insetY);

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
    sendWorker({ type: "connect", wsUrl: buildStreamWsUrl(device.pluginId, device.id) });
    sendWorker({ type: "sendControl", message: encodeRequestKeyframeControl() });
  }, [device.pluginId, device.id, sendWorker]);

  const captureScreenshot = useCallback(async (): Promise<Blob | null> => {
    const requestId = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    return new Promise<Blob | null>((resolve) => {
      screenshotResolversRef.current.set(requestId, (b) => resolve(b));
      sendWorker({ type: "screenshot", requestId });
      window.setTimeout(() => {
        if (screenshotResolversRef.current.has(requestId)) {
          screenshotResolversRef.current.delete(requestId);
          resolve(null);
        }
      }, 4500);
    });
  }, [sendWorker]);

  useEffect(() => {
    onHandleReady?.({ sendControl: sendJsonEvent, reconnect: handleReconnect, captureScreenshot });
    return () => onHandleReady?.(null);
  }, [onHandleReady, sendJsonEvent, handleReconnect, captureScreenshot]);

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
    const initialSize = readSize();
    const sizeInit =
      initialSize.cssWidth > 0 && initialSize.cssHeight > 0
        ? { cssWidth: initialSize.cssWidth, cssHeight: initialSize.cssHeight, dpr: initialSize.dpr }
        : {};
    let lastSizeKey = `${initialSize.cssWidth}x${initialSize.cssHeight}@${initialSize.dpr}`;
    const postResize = () => {
      const next = readSize();
      if (next.cssWidth <= 0 || next.cssHeight <= 0) return;
      const key = `${next.cssWidth}x${next.cssHeight}@${next.dpr}`;
      if (key === lastSizeKey) return;
      lastSizeKey = key;
      worker.postMessage({ type: "resize", cssWidth: next.cssWidth, cssHeight: next.cssHeight, dpr: next.dpr });
    };
    const resizeAbort = new AbortController();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(postResize) : null;
    ro?.observe(canvas);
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

    const wsUrl = buildStreamWsUrl(device.pluginId, device.id);
    let lastDecodedFrames = 0;
    worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMessage>) => {
      const msg = ev.data;
      if (msg.type === "telemetry") {
        setTelemetry(msg.telemetry);
        callbacks.current.onTelemetry?.(msg.telemetry);
        if (msg.telemetry.decodedFrames > lastDecodedFrames) {
          lastDecodedFrames = msg.telemetry.decodedFrames;
          setErrorText(null);
        }
      } else if (msg.type === "generation") {
        callbacks.current.onGeneration?.(msg.generation, msg.currentUrl);
      } else if (msg.type === "screenshotResult") {
        const resolver = screenshotResolversRef.current.get(msg.requestId);
        screenshotResolversRef.current.delete(msg.requestId);
        resolver?.(msg.blob, msg.error);
      } else if (msg.type === "frame") {
        const ctx = canvas.getContext("2d");
        if (ctx) {
          if (canvas.width !== msg.width || canvas.height !== msg.height) {
            canvas.width = msg.width;
            canvas.height = msg.height;
          }
          ctx.drawImage(msg.bitmap, 0, 0);
        }
        msg.bitmap.close();
      } else if (msg.type === "visualCue") {
        const cue = msg.cue;
        if (typeof cue.nx === "number" && typeof cue.ny === "number") {
          cueSeqRef.current += 1;
          const id = cueSeqRef.current;
          setCues((prev) => [...prev.slice(-5), { id, kind: cue.kind, x: cue.nx, y: cue.ny, x2: cue.nx2, y2: cue.ny2 }]);
          const timer = window.setTimeout(() => {
            cueTimers.delete(timer);
            setCues((prev) => prev.filter((item) => item.id !== id));
          }, cue.kind === "swipe" ? 860 : 720);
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
        setNoOffscreen(true);
        worker.postMessage({ type: "init", canvas: null, wsUrl, ...sizeInit });
      }
    } else {
      setNoOffscreen(true);
      worker.postMessage({ type: "init", canvas: null, wsUrl, ...sizeInit });
    }

    return () => {
      resizeAbort.abort();
      ro?.disconnect();
      for (const timer of cueTimers) window.clearTimeout(timer);
      pointerTrackerRef.current.releaseAll();
      worker.postMessage({ type: "dispose" });
      worker.terminate();
      workerRef.current = null;
      screenshotResolversRef.current.clear();
    };
  }, [device.pluginId, device.id, canvasEpoch, workerUrl]);

  const mapPointer = (e: React.PointerEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const fw = telemetry.width || device.capabilities.nativeWidth || rect.width;
    const fh = telemetry.height || device.capabilities.nativeHeight || rect.height;
    return mapClientPointToNormalized(e.clientX, e.clientY, rect, fw, fh, true);
  };

  const buttonName = (button: number): "left" | "middle" | "right" =>
    button === 2 ? "right" : button === 1 ? "middle" : "left";

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus();
    const mapped = mapPointer(e);
    if (!mapped) return;
    if (isAIActive) onManualInterrupt?.();
    e.currentTarget.setPointerCapture(e.pointerId);
    const ev = pointerTrackerRef.current.pointerDown(e.pointerId, mapped.nx, mapped.ny);
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "pointer", action: "down", x: ev.nx, y: ev.ny, button: buttonName(e.button), pointerId: e.pointerId });
    } else {
      const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_DOWN, ev.nx, ev.ny);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mapped = mapPointer(e);
    if (!mapped) return;
    const tracked = pointerTrackerRef.current.pointerMove(e.pointerId, mapped.nx, mapped.ny);
    if (tracked) {
      if (supportsMouse || isDirtyRect) {
        sendJsonEvent({ type: "pointer", action: "move", x: tracked.nx, y: tracked.ny, pointerId: e.pointerId });
      } else {
        const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_MOVE, tracked.nx, tracked.ny);
        sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
      }
    } else if (supportsHover) {
      sendJsonEvent({ type: "pointer", action: "hover", x: mapped.nx, y: mapped.ny });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mapped = mapPointer(e);
    const tracked = pointerTrackerRef.current.pointerUp(e.pointerId, mapped?.nx, mapped?.ny);
    if (!tracked) return;
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "pointer", action: "up", x: tracked.nx, y: tracked.ny, button: buttonName(e.button), pointerId: e.pointerId });
    } else {
      const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_UP, tracked.nx, tracked.ny);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const mapped = mapPointer(e);
    if (!mapped) return;
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "scroll", x: mapped.nx, y: mapped.ny, deltaX: e.deltaX, deltaY: e.deltaY });
    } else {
      const buf = encodeScrollPacket(mapped.nx, mapped.ny, e.deltaX, e.deltaY);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.shiftKey && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
      return;
    }
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    e.preventDefault();
    e.stopPropagation();
    if (isAIActive && NAV_KEYS.has(e.key)) onManualInterrupt?.();
    const modifiers = extractModifiers(e);
    sendJsonEvent({
      type: "key",
      key: e.key,
      action: "press",
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  const handleResizePreset = async (preset: string) => {
    let target: { width: number; height: number } | null = null;
    if (preset === "1920x1080") target = { width: 1920, height: 1080 };
    else if (preset === "2560x1440") target = { width: 2560, height: 1440 };
    else if (preset === "fit") {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      target = computeFitWindowSize(rect.width - insetX, rect.height - insetY);
    }
    if (!target) return;
    const event: DeviceInputEvent = { type: "resize", width: target.width, height: target.height };
    if (telemetry.connected && workerRef.current) {
      sendJsonEvent(event);
      return;
    }
    try {
      await coreApi.sendDeviceInput(device.pluginId, device.id, [event], generation ?? undefined);
    } catch (err) {
      addToast("error", err instanceof Error ? err.message : t("viewport.resizeFailed", "Resize failed"));
    }
  };

  const handleScreenshot = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      const blob = await captureScreenshot();
      if (!blob) {
        addToast("error", t("viewport.screenshotFailed", "Screenshot failed"));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement("a"), {
        href: url,
        download: `${device.id}-${Date.now()}.jpg`,
      });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      addToast("success", t("viewport.screenshotSaved", "Screenshot saved"));
    } finally {
      setCapturing(false);
    }
  };

  const hasFrame = telemetry.decodedFrames > 0;
  const dims = telemetry.width > 0 && telemetry.height > 0 ? `${telemetry.width}×${telemetry.height}` : "";

  const canvasElement = (
    <div className={`relative w-full h-full overflow-hidden bg-wb-card${resolvedVariant === "bare" && className ? ` ${className}` : ""}`}>
      <canvas
        key={canvasEpoch}
        ref={canvasRef}
        tabIndex={0}
        aria-label={t("viewport.canvasAria", "Live screen for {{name}}", { name: device.name })}
        onFocus={() => setCanvasFocused(true)}
        onBlur={() => setCanvasFocused(false)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        className="block w-full h-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-wb-accent"
      />
      {cues.length > 0 && (
        <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" aria-hidden="true">
          {cues.map((cue) =>
            cue.kind === "swipe" && typeof cue.x2 === "number" && typeof cue.y2 === "number" ? (
              <svg key={cue.id} className="wb-cue-swipe-svg absolute inset-0 w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                <line x1={cue.x * 100} y1={cue.y * 100} x2={cue.x2 * 100} y2={cue.y2 * 100} stroke="var(--wb-halo-cyan)" strokeWidth="1.4" strokeLinecap="round" />
                <circle cx={cue.x * 100} cy={cue.y * 100} r="1.8" fill="var(--wb-halo-cyan)" />
              </svg>
            ) : (
              <div key={cue.id} className="wb-cue-tap" style={{ left: `${cue.x * 100}%`, top: `${cue.y * 100}%` }}>
                <span className="wb-cue-tap-ring absolute w-9 h-9 rounded-full border-2 border-wb-halo-cyan" />
                <span className="wb-cue-tap-core absolute w-3 h-3 rounded-full bg-wb-halo-cyan/80" />
              </div>
            ),
          )}
        </div>
      )}
      {canvasFocused && resolvedVariant === "bare" && (
        <div className="pointer-events-none absolute top-2 right-2 z-[6] px-2 py-0.5 rounded-full text-[10px] font-medium bg-black/60 text-white/90">
          {t("viewport.releaseFocusHint", "Shift+Esc to release focus")}
        </div>
      )}

      {telemetry.tier === "jpeg" && telemetry.insecureContext && (
        <div role="status" className="absolute top-2 left-1/2 -translate-x-1/2 z-10 inline-flex items-center gap-1.5 max-w-[92%] px-2.5 py-1 rounded-full text-[11px] text-wb-orange bg-wb-orange-soft border-[0.5px] border-wb-orange/35">
          <ShieldAlert size={13} className="shrink-0" />
          <span className="truncate">{t("viewport.insecureBanner", "Hardware decode requires HTTPS or localhost")}</span>
        </div>
      )}
      {noOffscreen && (
        <div role="status" className="absolute top-9 right-2 z-10 px-2 py-0.5 rounded-full text-[10px] text-wb-muted bg-wb-bar border-[0.5px] border-wb-sep">
          {t("viewport.noOffscreenWarning", "Main-thread fallback")}
        </div>
      )}

      {!hasFrame && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 px-4 text-center pointer-events-none text-wb-muted text-[12px]"
          style={{ background: "var(--wb-surface-subtle)" }}
        >
          {!errorText && <span className="w-5 h-5 rounded-full border-2 border-wb-sep border-t-wb-accent animate-spin" aria-hidden="true" />}
          <span className={errorText ? "text-wb-red max-w-[90%] break-words" : undefined}>
            {errorText ?? (telemetry.connected ? t("viewport.waitingFirstFrame", "Waiting for first frame") : t("viewport.connecting", "Connecting"))}
          </span>
          {errorText && (
            <button type="button" className="pointer-events-auto wb-pill-btn is-compact active:scale-[0.97]" onClick={handleReconnect}>
              {t("viewport.reconnect", "Reconnect")}
            </button>
          )}
        </div>
      )}
    </div>
  );

  if (resolvedVariant === "bare") {
    return canvasElement;
  }

  const isPortraitPhone = resolvedVariant === "phone" && aspectH >= aspectW;

  const topHudPill = (
    <div className="w-full flex items-center justify-center gap-2 shrink-0 min-h-[26px]">
      <div
        className="inline-flex items-center gap-1.5 h-[24px] px-2.5 rounded-full text-[11px] font-medium wb-tabular border-[0.5px] border-wb-sep text-wb-muted"
        style={{
          background: "var(--wb-glass-bg)",
          backdropFilter: "var(--wb-glass-filter)",
          WebkitBackdropFilter: "var(--wb-glass-filter)",
          boxShadow: "var(--wb-shadow-pill)",
        }}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${telemetry.connected ? "bg-wb-green" : errorText ? "bg-wb-red" : "bg-wb-orange"}`} />
        <span>{telemetry.connected && hasFrame ? dims : telemetry.connected ? t("viewport.waitingFirstFrame", "Waiting for frame") : t("viewport.connecting", "Connecting")}</span>
        <span className="opacity-70">· {tierLabel(telemetry.tier, t)}</span>
        {hasFrame && (
          <span className="opacity-70">
            · {telemetry.fps > 1 || (telemetry.fps === 1 && !telemetry.tier.startsWith("webcodecs-"))
              ? `${telemetry.fps}fps`
              : t("viewport.live", "Live")}
          </span>
        )}
        {generation !== null && <span className="opacity-70">· {t("viewport.generationLabel", { gen: generation, defaultValue: `gen ${generation}` })}</span>}
      </div>
      {supportsResize && (() => {
        const currentSizeValue = telemetry.width > 0 && telemetry.height > 0 ? `${telemetry.width}x${telemetry.height}` : "";
        const presetOptions = [
          { value: "1920x1080", label: t("viewport.resize1080p", "1920×1080") },
          { value: "2560x1440", label: t("viewport.resize1440p", "2560×1440") },
          ...(currentSizeValue && currentSizeValue !== "1920x1080" && currentSizeValue !== "2560x1440"
            ? [{ value: currentSizeValue, label: dims }]
            : []),
          { value: "fit", label: t("viewport.resizeFitWindow", "Fit Window") },
        ];
        return (
          <MacSelect
            compact
            value={currentSizeValue}
            onValueChange={(preset) => {
              if (preset !== currentSizeValue) void handleResizePreset(preset);
            }}
            ariaLabel={t("viewport.resizeLabel", "Resolution")}
            placeholder={dims || t("viewport.resizeLabel", "Resolution")}
            options={presetOptions}
          />
        );
      })()}
    </div>
  );

  const sendSystemKey = (key: "back" | "home" | "app_switch" | "enter") => {
    if (isAIActive) onManualInterrupt?.();
    sendJsonEvent({ type: "system_key", key });
  };

  const bottomCapsule = (
    <div className="@container shrink-0 w-full flex flex-col items-center">
      <div
        className="wb-glass-capsule h-8 max-w-full px-1.5 overflow-x-auto wb-scroll-hidden"
        style={{
          background: "var(--wb-glass-bg)",
          backdropFilter: "var(--wb-glass-filter)",
          WebkitBackdropFilter: "var(--wb-glass-filter)",
          boxShadow: "inset 0 0.5px 0 var(--wb-glass-rim-top), var(--wb-shadow-glass)",
        }}
      >
        {supportsSystemKeys && (
          <>
            <MacTooltip content={t("viewport.backKey", "Back")}>
              <button
                type="button"
                aria-label={t("viewport.backKey", "Back")}
                className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer"
                onClick={() => sendSystemKey("back")}
              >
                <ChevronLeft size={12} />
                <span className="hidden @[360px]:inline">{t("viewport.backKey", "Back")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.homeKey", "Home")}>
              <button
                type="button"
                aria-label={t("viewport.homeKey", "Home")}
                className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer"
                onClick={() => sendSystemKey("home")}
              >
                <Circle size={10} />
                <span className="hidden @[360px]:inline">{t("viewport.homeKey", "Home")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.appSwitchKey", "Recents")}>
              <button
                type="button"
                aria-label={t("viewport.appSwitchKey", "Recents")}
                className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer"
                onClick={() => sendSystemKey("app_switch")}
              >
                <Layers size={11.5} />
                <span className="hidden @[400px]:inline">{t("viewport.appSwitchKey", "Recents")}</span>
              </button>
            </MacTooltip>
            <MacTooltip content={t("viewport.enterKey", "Enter")}>
              <button
                type="button"
                aria-label={t("viewport.enterKey", "Enter")}
                className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer"
                onClick={() => sendSystemKey("enter")}
              >
                <CornerDownLeft size={11.5} />
                <span className="hidden @[460px]:inline">{t("viewport.enterKey", "Enter")}</span>
              </button>
            </MacTooltip>
          </>
        )}
        <MacTooltip content={t("viewport.screenshot", "Screenshot")}>
          <button
            type="button"
            aria-label={t("viewport.screenshot", "Screenshot")}
            className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer disabled:opacity-50"
            disabled={capturing}
            onClick={() => void handleScreenshot()}
          >
            <Camera size={12} />
            <span className="hidden @[360px]:inline">{capturing ? t("viewport.capturing", "Saving…") : t("viewport.screenshot", "Screenshot")}</span>
          </button>
        </MacTooltip>
        <MacTooltip content={t("viewport.reconnect", "Reconnect")}>
          <button
            type="button"
            aria-label={t("viewport.reconnect", "Reconnect")}
            className="inline-flex items-center justify-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium whitespace-nowrap shrink-0 text-wb-text hover:bg-wb-hover active:scale-[0.96] transition-[transform,background-color] duration-100 cursor-pointer"
            onClick={handleReconnect}
          >
            <RotateCw size={11.5} />
            <span className="hidden @[360px]:inline">{t("viewport.reconnect", "Reconnect")}</span>
          </button>
        </MacTooltip>
      </div>
    </div>
  );

  return (
    <div ref={stageRef} className={`relative flex flex-col items-center justify-between gap-2.5 px-4 py-3 w-full h-full min-h-0 bg-wb-canvas overflow-hidden${className ? ` ${className}` : ""}`}>
      {topHudPill}

      <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden">
        {resolvedVariant === "phone" ? (
          <div
            className="relative flex flex-col items-center transition-[box-shadow,border-color] duration-200"
            style={{
              padding: "9px",
              borderRadius: isPortraitPhone ? "23px" : "22px",
              background: "linear-gradient(155deg, #2f3136 0%, #17181c 48%, #25272c 100%)",
              boxShadow: isAIActive
                ? "0 0 0 2px color-mix(in srgb, var(--wb-accent) 60%, transparent), inset 0 1px 0.5px rgba(255,255,255,0.22), 0 22px 50px rgba(0,0,0,0.34)"
                : "inset 0 1px 0.5px rgba(255,255,255,0.22), inset 0 0 0 1px rgba(255,255,255,0.08), 0 22px 46px rgba(0,0,0,0.26), 0 4px 12px rgba(0,0,0,0.14)",
            }}
          >
            <div
              className="relative overflow-hidden bg-wb-card"
              style={{
                width: fitted ? `${fitted.width}px` : "auto",
                height: fitted ? `${fitted.height}px` : "auto",
                borderRadius: isPortraitPhone ? "14px" : "14px",
              }}
            >
              {canvasElement}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center">
            <div
              className="relative transition-[box-shadow,border-color] duration-200"
              style={{
                padding: "9px",
                borderRadius: "14px",
                background: "linear-gradient(160deg, #2a2c31 0%, #18191d 55%, #23252a 100%)",
                boxShadow: isAIActive
                  ? "0 0 0 2px color-mix(in srgb, var(--wb-accent) 60%, transparent), inset 0 1px 0.5px rgba(255,255,255,0.2), 0 22px 52px rgba(0,0,0,0.3)"
                  : "inset 0 1px 0.5px rgba(255,255,255,0.2), inset 0 0 0 1px rgba(255,255,255,0.08), 0 20px 48px rgba(0,0,0,0.24), 0 4px 12px rgba(0,0,0,0.12)",
              }}
            >
              <div
                className="relative overflow-hidden rounded-[6px] bg-wb-card"
                style={{
                  width: fitted ? `${fitted.width}px` : "auto",
                  height: fitted ? `${fitted.height}px` : "auto",
                }}
              >
                {canvasElement}
              </div>
            </div>
            {/* Subtle Apple Studio Display aluminum neck & foot */}
            <div
              aria-hidden="true"
              className="w-[64px] h-[20px]"
              style={{
                background: "linear-gradient(180deg, #b8bcc4 0%, #d9dde4 55%, #c5c9d1 100%)",
                clipPath: "polygon(12% 0%, 88% 0%, 100% 100%, 0% 100%)",
              }}
            />
            <div
              aria-hidden="true"
              className="w-[128px] h-[6px] rounded-full"
              style={{
                background: "linear-gradient(180deg, #e5e8ee 0%, #b6bac2 100%)",
                boxShadow: "0 4px 10px rgba(0,0,0,0.18)",
              }}
            />
          </div>
        )}
      </div>

      {canvasFocused && !isAIActive && (
        <div className="pointer-events-none absolute inset-x-4 top-[42px] z-[15] flex items-center justify-center">
          <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-medium bg-black/70 text-white/92 shadow-sm">
            {t("viewport.releaseFocusHint", "Shift+Esc to release focus")}
          </span>
        </div>
      )}
      {bottomSlot !== undefined ? (
        bottomSlot ? (
          <div className="pointer-events-none absolute inset-x-4 bottom-[52px] z-20 flex items-center justify-center">
            <div className="pointer-events-auto">{bottomSlot}</div>
          </div>
        ) : null
      ) : (
        isAIActive && diveHUD && (
          <div className="pointer-events-none absolute inset-x-4 bottom-[52px] z-20 flex items-center justify-center">
            <div className="pointer-events-auto">{diveHUD}</div>
          </div>
        )
      )}
      {bottomCapsule}
    </div>
  );
}
