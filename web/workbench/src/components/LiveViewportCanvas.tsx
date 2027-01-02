import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Camera, ChevronLeft, Circle, CornerDownLeft, Layers, RotateCw, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  ActivePointerTracker,
  BINARY_INPUT,
  computeFitWindowSize,
  encodeScrollPacket,
  encodeTouchPacket,
  extractModifiers,
  mapClientPointToNormalized,
  resolveStableViewportSize,
  type DeviceInputEvent,
} from "../lib/input-codec.ts";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { MediaDecoderTier, MediaTelemetry, NavigationMeta } from "../workers/media-worker.ts";
import { formatCompactDeviceLabel } from "./DeviceDetailTopbar.tsx";
import { MacSelect, MacTooltip } from "./ui/MacPrimitives.tsx";
import {
  INITIAL_MEDIA_TELEMETRY,
  VisualCueOverlay,
  useMediaWorkerCanvas,
  type MediaWorkerCanvasState,
  type UseMediaWorkerCanvasOptions,
  type ViewportVisualCue,
} from "./useMediaWorkerCanvas.tsx";

export {
  INITIAL_MEDIA_TELEMETRY,
  VisualCueOverlay,
  useMediaWorkerCanvas,
  type MediaWorkerCanvasState,
  type UseMediaWorkerCanvasOptions,
  type ViewportVisualCue,
};

export type ViewportFrameVariant = "auto" | "bare" | "phone" | "display";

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
  const ratio = Math.max(0.25, Math.min(4.0, (aspectWidth || 16) / Math.max(1, aspectHeight || 9)));

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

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
  }, [containerRef, ratio, insetX, insetY]);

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
  readonly imeBridge?: ReactNode;
  readonly onManualInterrupt?: () => void;
  readonly workerUrl?: string;
  readonly className?: string;
  readonly onGeneration?: (generation: number, currentUrl?: string, meta?: NavigationMeta) => void;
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
  imeBridge,
  onManualInterrupt,
  workerUrl = "./media-worker.js",
  className,
  onGeneration,
  onTelemetry,
  onHandleReady,
}: LiveViewportCanvasProps) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pointerTrackerRef = useRef(new ActivePointerTracker());
  const pendingInputRef = useRef<{
    move: { kind: "json"; event: DeviceInputEvent } | { kind: "touch"; nx: number; ny: number } | null;
    hover: DeviceInputEvent | null;
    scroll: { x: number; y: number; deltaX: number; deltaY: number; isMouse: boolean } | null;
    rafId: number | null;
  }>({ move: null, hover: null, scroll: null, rafId: null });

  const isDirtyRect = device.capabilities.codecs[0] === "dirty-rect";
  const initialTier: MediaDecoderTier = isDirtyRect
    ? "dirty-rect"
    : device.capabilities.codecs[0] === "jpeg"
      ? "jpeg"
      : "webcodecs-hw";
  const [capturing, setCapturing] = useState(false);
  const [canvasFocused, setCanvasFocused] = useState(false);
  const releasePointers = useCallback(() => {
    pointerTrackerRef.current.releaseAll();
  }, []);
  const {
    canvasRef,
    workerRef,
    canvasEpoch,
    telemetry,
    errorText,
    noOffscreen,
    cues,
    sendWorker,
    sendJsonEvent,
    handleReconnect,
    captureScreenshot,
  } = useMediaWorkerCanvas({
    pluginId: device.pluginId,
    deviceId: device.id,
    workerUrl,
    initialTier,
    onGeneration,
    onTelemetry,
    onDispose: releasePointers,
  });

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
  const capLogicalW = Number(device.capabilities.logicalWidth);
  const capLogicalH = Number(device.capabilities.logicalHeight);
  const hasCapLogical = Number.isFinite(capLogicalW) && capLogicalW > 0 && Number.isFinite(capLogicalH) && capLogicalH > 0;
  const stableAspect = resolveStableViewportSize(
    {
      logicalWidth: hasCapLogical ? capLogicalW : null,
      logicalHeight: hasCapLogical ? capLogicalH : null,
      nativeWidth: Number(device.capabilities.nativeWidth),
      nativeHeight: Number(device.capabilities.nativeHeight),
      frameWidth: telemetry.width,
      frameHeight: telemetry.height,
    },
    { width: defaultAspectW, height: defaultAspectH },
  );
  const aspectW = stableAspect.width;
  const aspectH = stableAspect.height;
  const stableLogicalW = hasCapLogical ? capLogicalW : aspectW;

  const insetX = resolvedVariant === "phone" ? 56 : resolvedVariant === "display" ? 52 : 0;
  const hasDockedHud = Boolean((bottomSlot !== undefined ? bottomSlot : isAIActive && diveHUD));
  const insetY = (resolvedVariant === "phone" ? 128 : resolvedVariant === "display" ? 142 : 0) + (hasDockedHud ? 42 : 0);
  const fitted = useFittedFrameBox(stageRef, aspectW, aspectH, insetX, insetY);

  useEffect(() => {
    onHandleReady?.({ sendControl: sendJsonEvent, reconnect: handleReconnect, captureScreenshot });
    return () => onHandleReady?.(null);
  }, [onHandleReady, sendJsonEvent, handleReconnect, captureScreenshot]);

  const mapPointer = (e: React.PointerEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>, clamp = true) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return mapClientPointToNormalized(e.clientX, e.clientY, rect, aspectW, aspectH, clamp);
  };

  const buttonName = (button: number): "left" | "middle" | "right" =>
    button === 2 ? "right" : button === 1 ? "middle" : "left";

  const flushPendingInputs = useCallback((skipHover = false) => {
    const pending = pendingInputRef.current;
    if (pending.rafId !== null) {
      cancelAnimationFrame(pending.rafId);
      pending.rafId = null;
    }
    const move = pending.move;
    const hover = pending.hover;
    const scroll = pending.scroll;
    pending.move = null;
    pending.hover = null;
    pending.scroll = null;
    if (move) {
      if (move.kind === "json") sendJsonEvent(move.event);
      else {
        const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_MOVE, move.nx, move.ny);
        sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
      }
    } else if (!skipHover && hover) {
      sendJsonEvent(hover);
    }
    if (scroll && (scroll.deltaX !== 0 || scroll.deltaY !== 0)) {
      if (scroll.isMouse) {
        sendJsonEvent({ type: "scroll", x: scroll.x, y: scroll.y, deltaX: scroll.deltaX, deltaY: scroll.deltaY });
      } else {
        const buf = encodeScrollPacket(scroll.x, scroll.y, scroll.deltaX, scroll.deltaY);
        sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
      }
    }
  }, [sendJsonEvent, sendWorker]);

  const scheduleInputFlush = useCallback(() => {
    const pending = pendingInputRef.current;
    if (pending.rafId !== null) return;
    pending.rafId = requestAnimationFrame(() => flushPendingInputs());
  }, [flushPendingInputs]);

  useEffect(() => () => {
    const pending = pendingInputRef.current;
    if (pending.rafId !== null) {
      cancelAnimationFrame(pending.rafId);
      pending.rafId = null;
    }
    pending.move = null;
    pending.hover = null;
    pending.scroll = null;
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus();
    const mapped = mapPointer(e, false);
    if (!mapped || !mapped.inside) return;
    flushPendingInputs(true);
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
    const pending = pendingInputRef.current;
    if (tracked) {
      pending.hover = null;
      pending.move =
        supportsMouse || isDirtyRect
          ? { kind: "json", event: { type: "pointer", action: "move", x: tracked.nx, y: tracked.ny, pointerId: e.pointerId } }
          : { kind: "touch", nx: tracked.nx, ny: tracked.ny };
      scheduleInputFlush();
    } else if (supportsHover) {
      pending.hover = { type: "pointer", action: "hover", x: mapped.nx, y: mapped.ny };
      scheduleInputFlush();
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mapped = mapPointer(e);
    const tracked = pointerTrackerRef.current.pointerUp(e.pointerId, mapped?.nx, mapped?.ny);
    if (!tracked) return;
    flushPendingInputs(true);
    if (supportsMouse || isDirtyRect) {
      sendJsonEvent({ type: "pointer", action: "up", x: tracked.nx, y: tracked.ny, button: buttonName(e.button), pointerId: e.pointerId });
    } else {
      const buf = encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_UP, tracked.nx, tracked.ny);
      sendWorker({ type: "sendBinary", buffer: buf }, [buf]);
    }
  };

  const handleWheelRef = useRef<(e: WheelEvent) => void>(() => {});
  handleWheelRef.current = (e: WheelEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const logicalW = stableLogicalW || rect.width;
    const mapped = mapClientPointToNormalized(e.clientX, e.clientY, rect, aspectW, aspectH, true);
    if (!mapped) return;
    e.preventDefault();
    const modeMul = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? Math.max(120, rect.height) : 1;
    const scale = supportsMouse && rect.width > 0 ? Math.max(1, Math.min(2.4, logicalW / rect.width)) : 1;
    const dx = e.deltaX * modeMul * scale;
    const dy = e.deltaY * modeMul * scale;
    if (dx === 0 && dy === 0) return;
    const pending = pendingInputRef.current;
    const prev = pending.scroll;
    pending.scroll = {
      x: mapped.nx,
      y: mapped.ny,
      deltaX: (prev?.deltaX ?? 0) + dx,
      deltaY: (prev?.deltaY ?? 0) + dy,
      isMouse: supportsMouse || isDirtyRect,
    };
    scheduleInputFlush();
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const listener = (ev: WheelEvent) => handleWheelRef.current(ev);
    canvas.addEventListener("wheel", listener, { passive: false });
    return () => canvas.removeEventListener("wheel", listener);
  }, [canvasRef, canvasEpoch]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.key === "Process") return;
    if (e.shiftKey && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.blur();
      return;
    }
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    e.preventDefault();
    e.stopPropagation();
    flushPendingInputs();
    if (isAIActive && NAV_KEYS.has(e.key)) onManualInterrupt?.();
    const lower = e.key.toLowerCase();
    if (
      lower === "v" &&
      !e.altKey &&
      !e.shiftKey &&
      ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)) &&
      typeof navigator !== "undefined" &&
      navigator.clipboard?.readText
    ) {
      void navigator.clipboard.readText().then(
        (text) => {
          if (text) sendJsonEvent({ type: "clipboard", text, paste: true });
          else sendJsonEvent({ type: "key", key: "v", action: "press", modifiers: ["ctrl"] });
        },
        () => sendJsonEvent({ type: "key", key: "v", action: "press", modifiers: ["ctrl"] }),
      );
      return;
    }
    if (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (lower === "v" || lower === "c" || lower === "x" || lower === "a" || lower === "z" || lower === "y")
    ) {
      sendJsonEvent({
        type: "key",
        key: lower,
        action: "press",
        modifiers: e.shiftKey ? ["ctrl", "shift"] : ["ctrl"],
      });
      return;
    }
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
  const displayW = hasCapLogical ? capLogicalW : telemetry.width;
  const displayH = hasCapLogical ? capLogicalH : telemetry.height;
  const dims = displayW > 0 && displayH > 0 ? `${Math.round(displayW)}×${Math.round(displayH)}` : "";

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
        onKeyDown={handleKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        className="block w-full h-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-wb-accent"
      />
      <VisualCueOverlay cues={cues} />
      {imeBridge}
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
          className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center pointer-events-none bg-wb-canvas"
          role="status"
          aria-live="polite"
        >
          <div
            className={`inline-flex items-center justify-center text-[12px] font-medium text-wb-text border-[0.5px] border-wb-sep ${
              errorText
                ? "flex-col gap-2.5 px-4 py-3 rounded-[14px] max-w-[90%]"
                : "gap-2 px-3.5 py-2 rounded-full max-w-[90%]"
            }`}
            style={{
              background: "var(--wb-glass-bg)",
              backdropFilter: "var(--wb-glass-filter)",
              WebkitBackdropFilter: "var(--wb-glass-filter)",
              boxShadow: "inset 0 0.5px 0 var(--wb-glass-rim-top), var(--wb-shadow-pill)",
            }}
          >
            {!errorText && (
              <span
                className="w-4 h-4 rounded-full border-2 border-wb-text/15 border-t-wb-accent animate-spin shrink-0"
                aria-hidden="true"
              />
            )}
            <span className={errorText ? "text-wb-red break-words leading-snug" : "truncate"}>
              {errorText ?? (telemetry.connected ? t("viewport.waitingFirstFrame", "Waiting for first frame") : t("viewport.connecting", "Connecting"))}
            </span>
            {errorText && (
              <button type="button" className="pointer-events-auto wb-pill-btn is-compact active:scale-[0.97]" onClick={handleReconnect}>
                {t("viewport.reconnect", "Reconnect")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );

  if (resolvedVariant === "bare") {
    return canvasElement;
  }

  const isPortraitPhone = resolvedVariant === "phone" && aspectH >= aspectW;

  const compactDeviceName = formatCompactDeviceLabel(device.name);
  const techDetailsTitle = [
    device.name,
    tierLabel(telemetry.tier, t),
    generation !== null ? t("viewport.generationLabel", { gen: generation, defaultValue: `gen ${generation}` }) : null,
  ].filter(Boolean).join(" · ");
  const statusSummary = telemetry.connected && hasFrame
    ? dims
    : telemetry.connected
      ? t("viewport.waitingFirstFrame", "Waiting for frame")
      : errorText
        ? t("viewport.disconnected", "Disconnected")
        : t("viewport.connectingShort", "Connecting");

  const topHudPill = (
    <div className="w-full flex items-center justify-center gap-2 shrink-0 min-h-[26px] max-w-full">
      <div
        className="inline-flex items-center gap-1.5 h-[24px] max-w-full min-w-0 px-2.5 rounded-full text-[11px] font-medium wb-tabular border-[0.5px] border-wb-sep text-wb-muted"
        title={techDetailsTitle}
        style={{
          background: "var(--wb-glass-bg)",
          backdropFilter: "var(--wb-glass-filter)",
          WebkitBackdropFilter: "var(--wb-glass-filter)",
          boxShadow: "var(--wb-shadow-pill)",
        }}
      >
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${telemetry.connected ? "bg-wb-green" : errorText ? "bg-wb-red" : "bg-wb-orange"}`} />
        {compactDeviceName && (
          <>
            <span className="text-wb-text font-semibold truncate min-w-0 max-w-[200px]">{compactDeviceName}</span>
            <span className="opacity-45 shrink-0" aria-hidden="true">·</span>
          </>
        )}
        <span className="whitespace-nowrap shrink-0">{statusSummary}</span>
        {hasFrame && (
          <span className="opacity-70 whitespace-nowrap shrink-0">
            · {telemetry.fps > 1 || (telemetry.fps === 1 && !telemetry.tier.startsWith("webcodecs-"))
              ? `${telemetry.fps}fps`
              : t("viewport.live", "Live")}
          </span>
        )}
      </div>
      {supportsResize && (() => {
        const currentSizeValue = displayW > 0 && displayH > 0 ? `${Math.round(displayW)}x${Math.round(displayH)}` : "";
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
            value={currentSizeValue || null}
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
                <span className="hidden @[410px]:inline">{t("viewport.backKey", "Back")}</span>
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
                <span className="hidden @[410px]:inline">{t("viewport.homeKey", "Home")}</span>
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
                <span className="hidden @[410px]:inline">{t("viewport.appSwitchKey", "Recents")}</span>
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
                <span className="hidden @[410px]:inline">{t("viewport.enterKey", "Enter")}</span>
              </button>
            </MacTooltip>
            <span className="w-px h-3.5 bg-wb-sep mx-0.5 shrink-0" aria-hidden="true" />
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
            <span className="hidden @[410px]:inline">{capturing ? t("viewport.capturing", "Saving…") : t("viewport.screenshot", "Screenshot")}</span>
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
            <span className="hidden @[410px]:inline">{t("viewport.reconnect", "Reconnect")}</span>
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
        {bottomSlot !== undefined ? (
          bottomSlot ? (
            <div className="mt-3 max-w-full flex items-center justify-center z-20">
              {bottomSlot}
            </div>
          ) : null
        ) : (
          isAIActive && diveHUD && (
            <div className="mt-3 max-w-full flex items-center justify-center z-20">
              {diveHUD}
            </div>
          )
        )}
      </div>

      {canvasFocused && !isAIActive && (
        <div className="pointer-events-none absolute inset-x-4 top-[42px] z-[15] flex items-center justify-center">
          <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-medium bg-black/70 text-white/92 shadow-sm">
            {t("viewport.releaseFocusHint", "Shift+Esc to release focus")}
          </span>
        </div>
      )}
      {bottomCapsule}
    </div>
  );
}
