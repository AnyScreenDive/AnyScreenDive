import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  computeFitWindowSize,
  resolveStableViewportSize,
  type DeviceInputEvent,
} from "../lib/input-codec.ts";
import { coreApi } from "../store/apiClient.ts";
import type { DeviceItemDTO } from "../store/types.ts";
import { useWorkbenchStore } from "../store/workbenchStore.ts";
import type { MediaDecoderTier, MediaTelemetry, NavigationMeta } from "../workers/media-worker.ts";
import { formatCompactDeviceLabel } from "./DeviceDetailTopbar.tsx";
import { LiveViewportBottomCapsule, LiveViewportTopHud } from "./LiveViewportChrome.tsx";
import {
  tierLabel,
  useFittedFrameBox,
  type LiveViewportHandle,
  type ViewportFrameVariant,
} from "./liveViewportGeometry.ts";
import { LiveViewportStatusPill } from "./LiveViewportStatusPill.tsx";
import {
  INITIAL_MEDIA_TELEMETRY,
  VisualCueOverlay,
  useMediaWorkerCanvas,
  type MediaWorkerCanvasState,
  type UseMediaWorkerCanvasOptions,
  type ViewportVisualCue,
} from "./useMediaWorkerCanvas.tsx";
import { useViewportPointerInput } from "./useViewportPointerInput.ts";

export {
  INITIAL_MEDIA_TELEMETRY,
  VisualCueOverlay,
  useFittedFrameBox,
  useMediaWorkerCanvas,
  type LiveViewportHandle,
  type MediaWorkerCanvasState,
  type UseMediaWorkerCanvasOptions,
  type ViewportFrameVariant,
  type ViewportVisualCue,
};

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
  const releasePointersRef = useRef<() => void>(() => {});
  const onDisposeCanvas = useCallback(() => releasePointersRef.current(), []);

  const isDirtyRect = device.capabilities.codecs[0] === "dirty-rect";
  const initialTier: MediaDecoderTier = isDirtyRect
    ? "dirty-rect"
    : device.capabilities.codecs[0] === "jpeg"
      ? "jpeg"
      : "webcodecs-hw";
  const [capturing, setCapturing] = useState(false);
  const [canvasFocused, setCanvasFocused] = useState(false);

  const worker = useMediaWorkerCanvas({
    pluginId: device.pluginId,
    deviceId: device.id,
    workerUrl,
    initialTier,
    codecs: device.capabilities.codecs,
    onGeneration,
    onTelemetry,
    onDispose: onDisposeCanvas,
  });
  const { telemetry } = worker;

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
    onHandleReady?.({
      sendControl: worker.sendJsonEvent,
      reconnect: worker.handleReconnect,
      captureScreenshot: worker.captureScreenshot,
    });
    return () => onHandleReady?.(null);
  }, [onHandleReady, worker.sendJsonEvent, worker.handleReconnect, worker.captureScreenshot]);

  const input = useViewportPointerInput({
    canvasRef: worker.canvasRef,
    canvasEpoch: worker.canvasEpoch,
    aspectW,
    aspectH,
    stableLogicalW,
    supportsHover,
    supportsMouse,
    isDirtyRect,
    isAIActive,
    onManualInterrupt,
    sendWorker: worker.sendWorker,
    sendJsonEvent: worker.sendJsonEvent,
  });
  releasePointersRef.current = input.releasePointers;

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
    if (telemetry.connected && worker.workerRef.current) {
      worker.sendJsonEvent(event);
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
      const blob = await worker.captureScreenshot();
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

  const hasFrame = worker.hasRenderedFrame || telemetry.decodedFrames > 0;
  const displayW = hasCapLogical ? capLogicalW : telemetry.width;
  const displayH = hasCapLogical ? capLogicalH : telemetry.height;
  const dims = displayW > 0 && displayH > 0 ? `${Math.round(displayW)}×${Math.round(displayH)}` : "";

  const canvasElement = (
    <div className={`relative w-full h-full overflow-hidden bg-wb-card${resolvedVariant === "bare" && className ? ` ${className}` : ""}`}>
      <canvas
        key={worker.canvasEpoch}
        ref={worker.canvasRef}
        tabIndex={0}
        aria-label={t("viewport.canvasAria", "Live screen for {{name}}", { name: device.name })}
        style={{ touchAction: "none" }}
        onFocus={() => setCanvasFocused(true)}
        onBlur={() => setCanvasFocused(false)}
        onPointerDown={input.handlePointerDown}
        onPointerMove={input.handlePointerMove}
        onPointerUp={input.handlePointerUp}
        onPointerCancel={input.handlePointerCancel}
        onLostPointerCapture={input.handlePointerCancel}
        onKeyDown={input.handleKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        className="block w-full h-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-wb-accent"
      />
      <VisualCueOverlay cues={worker.cues} />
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
      {worker.noOffscreen && (
        <div role="status" className="absolute top-9 right-2 z-10 px-2 py-0.5 rounded-full text-[10px] text-wb-muted bg-wb-bar border-[0.5px] border-wb-sep">
          {t("viewport.noOffscreenWarning", "Main-thread fallback")}
        </div>
      )}
      <LiveViewportStatusPill
        status={worker.streamStatus}
        errorText={worker.errorText}
        connected={telemetry.connected}
        hasRenderedFrame={hasFrame}
        onRefresh={worker.requestRefresh}
        onReconnect={worker.handleReconnect}
      />
    </div>
  );

  if (resolvedVariant === "bare") return canvasElement;

  const techDetailsTitle = [
    device.name,
    tierLabel(telemetry.tier, t),
    generation !== null ? t("viewport.generationLabel", { gen: generation, defaultValue: `gen ${generation}` }) : null,
  ].filter(Boolean).join(" · ");
  const statusSummary = telemetry.connected && hasFrame
    ? dims
    : telemetry.connected
      ? t("viewport.waitingFirstFrame", "Waiting for frame")
      : worker.errorText
        ? t("viewport.disconnected", "Disconnected")
        : t("viewport.connectingShort", "Connecting");

  return (
    <div ref={stageRef} className={`relative flex flex-col items-center justify-between gap-2.5 px-4 py-3 w-full h-full min-h-0 bg-wb-canvas overflow-hidden${className ? ` ${className}` : ""}`}>
      <LiveViewportTopHud
        compactDeviceName={formatCompactDeviceLabel(device.name)}
        techDetailsTitle={techDetailsTitle}
        statusSummary={statusSummary}
        telemetry={telemetry}
        hasFrame={hasFrame}
        errorText={worker.errorText}
        supportsResize={supportsResize}
        displayW={displayW}
        displayH={displayH}
        dims={dims}
        onResizePreset={(preset) => void handleResizePreset(preset)}
      />

      <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden">
        {resolvedVariant === "phone" ? (
          <div
            className="relative flex flex-col items-center transition-[box-shadow,border-color] duration-200 motion-reduce:transition-none"
            style={{
              padding: "9px",
              borderRadius: aspectH >= aspectW ? "23px" : "22px",
              background: "linear-gradient(155deg, #2f3136 0%, #17181c 48%, #25272c 100%)",
              boxShadow: isAIActive
                ? "0 0 0 2px color-mix(in srgb, var(--wb-accent) 60%, transparent), inset 0 1px 0.5px rgba(255,255,255,0.22), 0 22px 50px rgba(0,0,0,0.34)"
                : "inset 0 1px 0.5px rgba(255,255,255,0.22), inset 0 0 0 1px rgba(255,255,255,0.08), 0 22px 46px rgba(0,0,0,0.26), 0 4px 12px rgba(0,0,0,0.14)",
            }}
          >
            <div className="relative overflow-hidden bg-wb-card rounded-[14px]" style={{ width: fitted ? `${fitted.width}px` : "auto", height: fitted ? `${fitted.height}px` : "auto" }}>
              {canvasElement}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center">
            <div
              className="relative transition-[box-shadow,border-color] duration-200 motion-reduce:transition-none"
              style={{
                padding: "9px",
                borderRadius: "14px",
                background: "linear-gradient(160deg, #2a2c31 0%, #18191d 55%, #23252a 100%)",
                boxShadow: isAIActive
                  ? "0 0 0 2px color-mix(in srgb, var(--wb-accent) 60%, transparent), inset 0 1px 0.5px rgba(255,255,255,0.2), 0 22px 52px rgba(0,0,0,0.3)"
                  : "inset 0 1px 0.5px rgba(255,255,255,0.2), inset 0 0 0 1px rgba(255,255,255,0.08), 0 20px 48px rgba(0,0,0,0.24), 0 4px 12px rgba(0,0,0,0.12)",
              }}
            >
              <div className="relative overflow-hidden rounded-[6px] bg-wb-card" style={{ width: fitted ? `${fitted.width}px` : "auto", height: fitted ? `${fitted.height}px` : "auto" }}>
                {canvasElement}
              </div>
            </div>
            <div aria-hidden="true" className="w-[64px] h-[20px]" style={{ background: "linear-gradient(180deg, #b8bcc4 0%, #d9dde4 55%, #c5c9d1 100%)", clipPath: "polygon(12% 0%, 88% 0%, 100% 100%, 0% 100%)" }} />
            <div aria-hidden="true" className="w-[128px] h-[6px] rounded-full" style={{ background: "linear-gradient(180deg, #e5e8ee 0%, #b6bac2 100%)", boxShadow: "0 4px 10px rgba(0,0,0,0.18)" }} />
          </div>
        )}
        {bottomSlot !== undefined ? (
          bottomSlot ? <div className="mt-3 max-w-full flex items-center justify-center z-20">{bottomSlot}</div> : null
        ) : (
          isAIActive && diveHUD && <div className="mt-3 max-w-full flex items-center justify-center z-20">{diveHUD}</div>
        )}
      </div>

      {canvasFocused && !isAIActive && (
        <div className="pointer-events-none absolute inset-x-4 top-[42px] z-[15] flex items-center justify-center">
          <span className="px-2.5 py-0.5 rounded-full text-[10.5px] font-medium bg-black/70 text-white/92 shadow-sm">
            {t("viewport.releaseFocusHint", "Shift+Esc to release focus")}
          </span>
        </div>
      )}

      <LiveViewportBottomCapsule
        supportsSystemKeys={supportsSystemKeys}
        capturing={capturing}
        onSystemKey={(key) => {
          if (isAIActive) onManualInterrupt?.();
          worker.sendJsonEvent({ type: "system_key", key });
        }}
        onScreenshot={() => void handleScreenshot()}
        onReconnect={worker.handleReconnect}
      />
    </div>
  );
}
