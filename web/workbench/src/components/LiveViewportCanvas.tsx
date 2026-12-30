import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, ChevronLeft, Circle, CornerDownLeft, RotateCw, ShieldAlert } from "lucide-react";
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
import { MacSelect } from "./ui/MacPrimitives.tsx";

const INITIAL_TELEMETRY: MediaTelemetry = {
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

function tierLabel(tier: MediaDecoderTier, t: (key: string) => string): string {
  switch (tier) {
    case "webcodecs-hw":
      return t("viewport.tierHw");
    case "webcodecs-sw":
      return t("viewport.tierSw");
    case "dirty-rect":
      return t("viewport.tierDirtyRect");
    case "jpeg":
      return t("viewport.tierJpeg");
  }
}

export function LiveViewportCanvas({
  device,
  generation,
  onGeneration,
}: {
  readonly device: DeviceItemDTO;
  readonly generation: number | null;
  readonly onGeneration?: (generation: number, currentUrl?: string) => void;
}) {
  const { t } = useTranslation();
  const { addToast } = useWorkbenchStore();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pointerTrackerRef = useRef(new ActivePointerTracker());
  const screenshotResolversRef = useRef(new Map<string, (blob: Blob | null, err?: string) => void>());

  const [telemetry, setTelemetry] = useState<MediaTelemetry>(INITIAL_TELEMETRY);
  const [capturing, setCapturing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noOffscreen, setNoOffscreen] = useState(false);

  const supportsHover = device.capabilities.inputs.includes("hover");
  const supportsMouse = device.capabilities.inputs.includes("mouse");
  const supportsResize = device.capabilities.inputs.includes("resize");
  const supportsSystemKeys =
    device.capabilities.inputs.includes("system_keys") || device.platform.toLowerCase() === "android";
  const isDirtyRect = device.capabilities.codecs[0] === "dirty-rect";

  const sendWorker = useCallback((msg: MainToWorkerMessage, transfer?: Transferable[]) => {
    workerRef.current?.postMessage(msg, transfer ?? []);
  }, []);

  const sendJsonEvent = useCallback(
    (event: DeviceInputEvent) => {
      sendWorker({ type: "sendControl", message: JSON.stringify(event) });
    },
    [sendWorker],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const worker = new Worker("./media-worker.js");
    workerRef.current = worker;

    const wsUrl = buildStreamWsUrl(device.pluginId, device.id);
    worker.addEventListener("message", (ev: MessageEvent<WorkerToMainMessage>) => {
      const msg = ev.data;
      if (msg.type === "telemetry") {
        setTelemetry(msg.telemetry);
        if (msg.telemetry.connected) setErrorText(null);
      } else if (msg.type === "generation") {
        onGeneration?.(msg.generation, msg.currentUrl);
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
      } else if (msg.type === "error") {
        setErrorText(msg.message);
      }
    });

    if (typeof canvas.transferControlToOffscreen === "function") {
      try {
        const offscreen = canvas.transferControlToOffscreen();
        worker.postMessage({ type: "init", canvas: offscreen, wsUrl }, [offscreen]);
      } catch {
        setNoOffscreen(true);
        worker.postMessage({ type: "init", canvas: null, wsUrl });
      }
    } else {
      setNoOffscreen(true);
      worker.postMessage({ type: "init", canvas: null, wsUrl });
    }

    return () => {
      pointerTrackerRef.current.releaseAll();
      worker.postMessage({ type: "dispose" });
      worker.terminate();
      workerRef.current = null;
      screenshotResolversRef.current.clear();
    };
  }, [device.pluginId, device.id, onGeneration]);

  const mapPointer = (e: React.PointerEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const fw = telemetry.width || device.capabilities.nativeWidth;
    const fh = telemetry.height || device.capabilities.nativeHeight;
    return mapClientPointToNormalized(e.clientX, e.clientY, canvas.getBoundingClientRect(), fw, fh, true);
  };

  const buttonName = (button: number): "left" | "middle" | "right" =>
    button === 2 ? "right" : button === 1 ? "middle" : "left";

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus();
    const mapped = mapPointer(e);
    if (!mapped) return;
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
    if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
    e.preventDefault();
    const modifiers = extractModifiers(e);
    sendJsonEvent({
      type: "key",
      key: e.key,
      action: "press",
      ...(modifiers.length > 0 ? { modifiers } : {}),
    });
  };

  const handleReconnect = () => {
    setErrorText(null);
    sendWorker({ type: "connect", wsUrl: buildStreamWsUrl(device.pluginId, device.id) });
    sendWorker({ type: "sendControl", message: encodeRequestKeyframeControl() });
  };

  const handleResizePreset = async (preset: string) => {
    let target: { width: number; height: number } | null = null;
    if (preset === "1920x1080") target = { width: 1920, height: 1080 };
    else if (preset === "2560x1440") target = { width: 2560, height: 1440 };
    else if (preset === "fit") {
      const rect = stageRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      target = computeFitWindowSize(rect.width, rect.height);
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
      addToast("error", err instanceof Error ? err.message : t("viewport.resizeFailed"));
    }
  };

  const handleScreenshot = async () => {
    if (capturing) return;
    setCapturing(true);
    try {
      const requestId = `shot-${Date.now()}`;
      const blob = await new Promise<Blob | null>((resolve) => {
        screenshotResolversRef.current.set(requestId, (b) => resolve(b));
        sendWorker({ type: "screenshot", requestId });
        setTimeout(() => {
          if (screenshotResolversRef.current.has(requestId)) {
            screenshotResolversRef.current.delete(requestId);
            resolve(null);
          }
        }, 4000);
      });
      if (!blob) {
        addToast("error", t("viewport.screenshotFailed"));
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
      addToast("success", t("viewport.screenshotSaved"));
    } finally {
      setCapturing(false);
    }
  };

  const hasFrame = telemetry.decodedFrames > 0;
  const dims = telemetry.width > 0 && telemetry.height > 0 ? `${telemetry.width}×${telemetry.height}` : "";

  return (
    <div className="flex flex-col items-center justify-between gap-2.5 px-3 py-2.5 w-full h-full min-h-0 bg-wb-canvas">
      <div className="w-full flex items-center justify-center gap-2 shrink-0 min-h-[24px]">
        <div className="inline-flex items-center gap-1.5 h-[22px] px-2.5 rounded-full text-[11px] font-medium wb-tabular bg-wb-subtle border-[0.5px] border-wb-sep text-wb-muted">
          <span className={`w-1.5 h-1.5 rounded-full ${telemetry.connected ? "bg-wb-green" : errorText ? "bg-wb-red" : "bg-wb-orange"}`} />
          <span>{telemetry.connected && hasFrame ? dims : telemetry.connected ? t("viewport.waitingFirstFrame") : t("viewport.connecting")}</span>
          <span className="opacity-70">· {tierLabel(telemetry.tier, t)}</span>
          {telemetry.fps > 0 && <span className="opacity-70">· {telemetry.fps}fps</span>}
          {generation !== null && <span className="opacity-70">· {t("viewport.generationLabel", { gen: generation })}</span>}
        </div>
        {supportsResize && (
          <MacSelect
            compact
            value=""
            onValueChange={(preset) => void handleResizePreset(preset)}
            ariaLabel={t("viewport.resizeLabel")}
            placeholder={dims || t("viewport.resizeLabel")}
            options={[
              { value: "1920x1080", label: t("viewport.resize1080p") },
              { value: "2560x1440", label: t("viewport.resize1440p") },
              { value: "fit", label: t("viewport.resizeFitWindow") },
            ]}
          />
        )}
      </div>

      <div ref={stageRef} className="relative flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden">
        {telemetry.tier === "jpeg" && telemetry.insecureContext && (
          <div role="status" className="absolute top-1 z-10 inline-flex items-center gap-1.5 max-w-[92%] px-2.5 py-1 rounded-full text-[11px] text-wb-orange bg-wb-orange-soft border-[0.5px] border-wb-orange/35">
            <ShieldAlert size={13} className="shrink-0" />
            <span>{t("viewport.insecureBanner")}</span>
          </div>
        )}
        {noOffscreen && (
          <div role="status" className="absolute top-9 z-10 px-2.5 py-1 rounded-full text-[10.5px] text-wb-muted bg-wb-bar border-[0.5px] border-wb-sep">
            {t("viewport.noOffscreenWarning")}
          </div>
        )}

        <canvas
          ref={canvasRef}
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={handleWheel}
          onKeyDown={handleKeyDown}
          onContextMenu={(e) => e.preventDefault()}
          className="max-w-full max-h-full w-full h-full object-contain rounded-[10px] bg-black outline-none focus-visible:ring-2 focus-visible:ring-wb-accent"
        />

        {!hasFrame && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 pointer-events-none text-white/80 text-[12px]">
            <span>{errorText ?? t("viewport.connecting")}</span>
            {errorText && (
              <button
                type="button"
                className="pointer-events-auto wb-pill-btn is-compact"
                onClick={handleReconnect}
              >
                {t("viewport.reconnect")}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="shrink-0 wb-glass-capsule h-8 px-1.5">
        {supportsSystemKeys && (
          <>
            <button
              type="button"
              className="inline-flex items-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium text-wb-text hover:bg-wb-hover cursor-pointer"
              onClick={() => sendJsonEvent({ type: "system_key", key: "back" })}
            >
              <ChevronLeft size={12} />
              <span>{t("viewport.backKey")}</span>
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium text-wb-text hover:bg-wb-hover cursor-pointer"
              onClick={() => sendJsonEvent({ type: "system_key", key: "home" })}
            >
              <Circle size={10} />
              <span>{t("viewport.homeKey")}</span>
            </button>
          </>
        )}
        <button
          type="button"
          className="inline-flex items-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium text-wb-text hover:bg-wb-hover cursor-pointer"
          onClick={() => sendJsonEvent({ type: "system_key", key: "enter" })}
        >
          <CornerDownLeft size={11.5} />
          <span>{t("viewport.enterKey")}</span>
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium text-wb-text hover:bg-wb-hover cursor-pointer disabled:opacity-50"
          disabled={capturing}
          onClick={() => void handleScreenshot()}
        >
          <Camera size={12} />
          <span>{capturing ? t("viewport.capturing") : t("viewport.screenshot")}</span>
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 h-[24px] px-2 rounded-full border-0 bg-transparent text-[11px] font-medium text-wb-text hover:bg-wb-hover cursor-pointer"
          onClick={handleReconnect}
        >
          <RotateCw size={11.5} />
          <span>{t("viewport.reconnect")}</span>
        </button>
      </div>
    </div>
  );
}
