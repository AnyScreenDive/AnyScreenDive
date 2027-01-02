import type ReconnectingWebSocket from "reconnecting-websocket";
import { parseMediaPacket } from "../lib/framing.ts";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";
import { createDirtyRectRenderer } from "./dirty-rect-renderer.ts";
import { createVideoDecoders } from "./media-worker-decoders.ts";
import {
  parsePreferredCodec,
  type MainToWorkerMessage,
  type MediaCanvasContextLike,
  type MediaCanvasLike,
  type MediaCanvasSizingMode,
  type MediaDecoderController,
  type MediaDecoderDeps,
  type MediaDecoderTier,
  type MediaRenderPath,
  type MediaScreenshotMimeType,
  type MediaTelemetry,
  type NavigationMeta,
  type PreferredMediaCodec,
  type WorkerStreamStatus,
  type WorkerToMainMessage,
} from "./media-worker-protocol.ts";
import { createMediaDisplaySurface } from "./media-worker-surface.ts";
import { createMediaTelemetryTracker } from "./media-worker-telemetry.ts";
import { createStreamWatchdogRunner } from "./media-worker-watchdog.ts";
import { openStreamSocket } from "./media-worker-ws.ts";

export type {
  MainToWorkerMessage,
  MediaCanvasContextLike,
  MediaCanvasLike,
  MediaCanvasSizingMode,
  MediaDecoderController,
  MediaDecoderDeps,
  MediaDecoderTier,
  MediaRenderPath,
  MediaScreenshotMimeType,
  MediaTelemetry,
  NavigationMeta,
  PreferredMediaCodec,
  WorkerStreamStatus,
  WorkerToMainMessage,
};

const WS_OPEN = 1;

export function createMediaDecoderController(deps: MediaDecoderDeps): MediaDecoderController {
  const isSecure = deps.isSecureContext ?? false;
  const hasWebCodecs = deps.hasWebCodecs ?? false;
  const canvasSizingMode: MediaCanvasSizingMode = deps.canvasSizingMode ?? "viewport";
  const screenshotMimeType: MediaScreenshotMimeType = deps.screenshotMimeType ?? "image/jpeg";
  const stopReconnectOnNormalClose = deps.stopReconnectOnNormalClose ?? false;
  const createCanvas =
    deps.createCanvas ??
    ((w: number, h: number) => (typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : null));
  const createBitmap =
    deps.createImageBitmap ?? ((source: ImageBitmapSource) => createImageBitmap(source));
  const createImgData =
    deps.createImageData ??
    ((data: Uint8ClampedArray<ArrayBuffer>, w: number, h: number) => new ImageData(data, w, h));

  const initialTier: MediaDecoderTier = isSecure && hasWebCodecs ? "webcodecs-hw" : "jpeg";

  let disposed = false;
  let connected = false;
  let decodedFrames = 0;
  let droppedPFrames = 0;
  let width = 0;
  let height = 0;
  let sessionWidth = 0;
  let sessionHeight = 0;
  let tier: MediaDecoderTier = initialTier;
  let fallbackReason: string | null =
    initialTier === "jpeg" ? (isSecure ? "videodecoder_unavailable" : "insecure_context") : null;
  let lastTierKey = "";
  let ws: ReconnectingWebSocket | null = null;
  let lastFps = 0;
  let lastFirstFrameAtMs: number | null = null;

  const surface = createMediaDisplaySurface(canvasSizingMode, createCanvas);
  const post = (msg: WorkerToMainMessage, transfer?: Transferable[]) => deps.postMessage(msg, transfer ?? []);
  const sendCtrl = (txt: string) => {
    if (deps.sendControl) deps.sendControl(txt);
    else if (ws?.readyState === WS_OPEN) ws.send(txt);
  };

  const watchdog = createStreamWatchdogRunner({
    isDisposed: () => disposed,
    onStatusChange: (status, reason) =>
      post({
        type: "streamStatus",
        status,
        ...(reason ? { reason } : {}),
      }),
    onRequestKeyframe: () => sendCtrl(encodeRequestKeyframeControl()),
  });

  const recordFrame = (w: number, h: number) => {
    decoders.clearWatchdog();
    decodedFrames += 1;
    if (w > 0 && h > 0) {
      width = w;
      height = h;
    }
    watchdog.dispatch({ type: "frame_rendered", nowMs: performance.now() });
    telemetry.recordFrame();
  };

  const drawFrame = (src: VideoFrame | ImageBitmap, w: number, h: number, isBitmap: boolean) => {
    if (disposed) {
      src.close();
      return;
    }
    if (surface.getCanvas() && surface.getContext()) {
      try {
        const sized = surface.syncSize(w, h);
        const ctx = surface.getContext();
        if (sized && ctx) ctx.drawImage(src, 0, 0, sized.dw, sized.dh);
        surface.cacheLastFrame(src, w, h);
        if (sized) recordFrame(w, h);
      } finally {
        src.close();
      }
      return;
    }
    if (isBitmap) {
      recordFrame(w, h);
      post({ type: "frame", bitmap: src as ImageBitmap, width: w, height: h }, [src as ImageBitmap]);
      return;
    }
    void createBitmap(src as VideoFrame)
      .then((bm) => drawFrame(bm, bm.width || w, bm.height || h, true))
      .catch(() => {})
      .finally(() => src.close());
  };

  const dirtyRenderer = createDirtyRectRenderer({
    isDisposed: () => disposed,
    isDirtyTierActive: () => tier === "dirty-rect",
    getSize: () => ({ width, height }),
    setSize: (w, h) => {
      width = w;
      height = h;
    },
    onFlush: async (backing, w, h, epoch) => {
      if (disposed || !dirtyRenderer.isCurrentEpoch(epoch)) return;
      const sized = surface.syncSize(w, h);
      const ctx = surface.getContext();
      if (sized && ctx) {
        ctx.drawImage(backing, 0, 0, sized.dw, sized.dh);
        recordFrame(w, h);
        return;
      }
      const bm = await createBitmap(backing as ImageBitmapSource);
      if (disposed || !dirtyRenderer.isCurrentEpoch(epoch)) {
        bm.close();
        return;
      }
      recordFrame(bm.width, bm.height);
      post({ type: "frame", bitmap: bm, width: bm.width, height: bm.height }, [bm]);
    },
    onError: (message) => post({ type: "error", message }),
    sendControl: sendCtrl,
    createCanvas,
    createImageBitmap: createBitmap,
    createImageData: createImgData,
  });

  const buildSnapshot = (fps: number, firstFrameAtMs: number | null): MediaTelemetry => ({
    fps,
    width: sessionWidth > 0 ? sessionWidth : width,
    height: sessionHeight > 0 ? sessionHeight : height,
    tier,
    insecureContext: !isSecure,
    firstFrameAtMs,
    connected,
    droppedPFrames,
    decodedFrames,
    dirtyRectTiles: dirtyRenderer.getTileCount(),
    renderPath: surface.hasOffscreenContext() ? "offscreen" : "bitmap-fallback",
    fallbackReason,
    streamStatus: watchdog.getStatus(),
  });

  const telemetry = createMediaTelemetryTracker({
    isDisposed: () => disposed,
    getSnapshot: (fps, firstFrameAtMs) => {
      lastFps = fps;
      lastFirstFrameAtMs = firstFrameAtMs;
      return buildSnapshot(fps, firstFrameAtMs);
    },
    onEmit: (snap) => post({ type: "telemetry", telemetry: snap }),
  });

  const notifyTier = (reason: string | null) => {
    if (disposed) return;
    const key = `${tier}:${!isSecure}:${reason ?? ""}`;
    if (key === lastTierKey) return;
    lastTierKey = key;
    deps.onModeSwitch?.(tier, reason);
    post({ type: "tier", tier, insecureContext: !isSecure, reason });
  };

  const decoders = createVideoDecoders({
    isDisposed: () => disposed,
    isSecureContext: isSecure,
    hasWebCodecs,
    getTier: () => tier,
    setTier: (nextTier, reason) => {
      tier = nextTier;
      fallbackReason = reason;
      notifyTier(reason);
    },
    getSize: () => ({ width, height }),
    getDecodedFrames: () => decodedFrames,
    resetDecodedFrames: () => {
      decodedFrames = 0;
    },
    isConnected: () => connected,
    onFrame: drawFrame,
    onDroppedPFrame: () => {
      droppedPFrames += 1;
    },
    onError: (message) => post({ type: "error", message }),
    sendControl: sendCtrl,
    createImageBitmap: createBitmap,
    emitTelemetry: (force) => telemetry.emit(force),
  });

  const applyPreferredCodec = (codec: PreferredMediaCodec) => {
    if (codec === "jpeg") decoders.enterJpeg("preferred_codec");
    else if (codec === "dirty-rect") decoders.enterDirtyRect(null);
    else decoders.applyPreferredH264();
  };

  const onBinaryMessage = (raw: ArrayBuffer | Uint8Array) => {
    if (disposed) return;
    const pkt = parseMediaPacket(raw);
    if (!pkt) return;
    if (pkt.kind === "session") {
      dirtyRenderer.clearQueue();
      if (pkt.width > 0 && pkt.height > 0) {
        const dimsChanged = pkt.width !== sessionWidth || pkt.height !== sessionHeight;
        sessionWidth = pkt.width;
        sessionHeight = pkt.height;
        width = pkt.width;
        height = pkt.height;
        if (pkt.isClientResize) surface.clearOnSameSizeResize(pkt.width, pkt.height);
        else surface.syncSize(pkt.width, pkt.height);
        if (dimsChanged || pkt.isClientResize) dirtyRenderer.handleSessionResize(pkt.width, pkt.height, pkt.isClientResize);
        if (pkt.isClientResize) {
          decoders.clearPendingJpeg();
          if (tier === "webcodecs-hw" || tier === "webcodecs-sw") decoders.setAwaitingKeyframe(true);
        }
        telemetry.emit();
      }
      return;
    }
    if (pkt.kind === "dirty-rect") {
      watchdog.dispatch({ type: "packet_received", nowMs: performance.now() });
      if (tier !== "dirty-rect") decoders.enterDirtyRect(null);
      dirtyRenderer.enqueue(pkt);
      void dirtyRenderer.drain();
      return;
    }
    if (pkt.kind === "jpeg") {
      watchdog.dispatch({ type: "packet_received", nowMs: performance.now() });
      if (tier !== "jpeg") decoders.enterJpeg("server_jpeg_stream");
      decoders.decodeJpeg(pkt.payload);
      return;
    }
    if (tier === "jpeg" || tier === "dirty-rect") return;
    if (pkt.kind === "config") {
      decoders.handleConfig(pkt.payload);
      return;
    }
    watchdog.dispatch({ type: "packet_received", nowMs: performance.now() });
    if (pkt.kind === "keyframe") decoders.handleKeyframe(pkt.payload, pkt.ptsUs);
    else decoders.handleDelta(pkt.payload, pkt.ptsUs);
  };

  const setConnected = (next: boolean) => {
    if (disposed) return;
    connected = next;
    if (!next) {
      telemetry.resetFpsWindow();
      watchdog.dispatch({ type: "disconnected", intentional: false });
    } else {
      decoders.setAwaitingKeyframe(true);
      watchdog.dispatch({ type: "connected", nowMs: performance.now() });
    }
    telemetry.emit(true);
  };

  const disconnect = (intentional = true) => {
    dirtyRenderer.clearQueue();
    if (ws) {
      try {
        ws.close(1000, "client_disconnect");
      } catch {
        /* ignore */
      }
      ws = null;
    }
    connected = false;
    watchdog.clearTimer();
    decoders.resetForDisconnect();
    decodedFrames = 0;
    telemetry.resetFpsWindow();
    watchdog.dispatch({ type: "disconnected", intentional });
    telemetry.emit(true);
  };

  const connect = (wsUrl: string) => {
    disconnect(true);
    watchdog.dispatch({ type: "manual_reconnect" });
    ws = openStreamSocket(wsUrl, (s) => ws === s, {
      isDisposed: () => disposed,
      stopReconnectOnNormalClose,
      isProtectedScreen: () => watchdog.isProtectedScreen(),
      onOpen: () => {
        connected = true;
        decoders.setAwaitingKeyframe(true);
        watchdog.dispatch({ type: "connected", nowMs: performance.now() });
      },
      onClose: () => setConnected(false),
      onProtectedScreen: (reason) => watchdog.dispatch({ type: "protected_screen" }, reason),
      onPost: post,
      onBinary: onBinaryMessage,
      onSendControl: sendCtrl,
      onTelemetryForce: () => telemetry.emit(true),
    });
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    telemetry.dispose();
    watchdog.dispose();
    disconnect(true);
    decoders.dispose();
    dirtyRenderer.dispose();
    surface.dispose();
  };

  const redrawIfUnpainted = (w: number, h: number) => {
    if (decodedFrames === 0 && connected) recordFrame(w, h);
  };

  const handleMessage = (msg: MainToWorkerMessage) => {
    switch (msg.type) {
      case "init": {
        if (msg.canvas) surface.setCanvas(msg.canvas);
        surface.applyViewportSize(msg.cssWidth, msg.cssHeight, msg.dpr, dirtyRenderer.getBackingCanvas(), redrawIfUnpainted);
        surface.ensureContext();
        const pref = parsePreferredCodec(msg.preferredCodec);
        if (pref) applyPreferredCodec(pref);
        else notifyTier(fallbackReason);
        if (msg.wsUrl) connect(msg.wsUrl);
        break;
      }
      case "connect": {
        const pref = parsePreferredCodec(msg.preferredCodec);
        if (pref) applyPreferredCodec(pref);
        connect(msg.wsUrl);
        break;
      }
      case "disconnect":
        disconnect(true);
        break;
      case "resize":
        surface.applyViewportSize(msg.cssWidth, msg.cssHeight, msg.dpr, dirtyRenderer.getBackingCanvas(), redrawIfUnpainted);
        break;
      case "setCodec":
        applyPreferredCodec(msg.codec);
        break;
      case "sendBinary":
        if (ws?.readyState === WS_OPEN) ws.send(msg.buffer);
        break;
      case "sendControl":
        sendCtrl(msg.message);
        break;
      case "screenshot":
        void surface
          .captureScreenshot(tier, dirtyRenderer.getBackingCanvas(), screenshotMimeType)
          .then((blob) => post({ type: "screenshotResult", requestId: msg.requestId, blob }))
          .catch((err) =>
            post({ type: "screenshotResult", requestId: msg.requestId, blob: null, error: err instanceof Error ? err.message : String(err) }),
          );
        break;
      case "dispose":
        dispose();
        break;
    }
  };

  return {
    handleMessage,
    onBinaryMessage,
    setConnected,
    getTelemetry: () => buildSnapshot(lastFps, lastFirstFrameAtMs),
    dispose,
  };
}

if (
  typeof self !== "undefined" &&
  typeof (self as unknown as DedicatedWorkerGlobalScope).postMessage === "function" &&
  typeof (self as unknown as DedicatedWorkerGlobalScope).addEventListener === "function"
) {
  const scope = self as unknown as DedicatedWorkerGlobalScope;
  const controller = createMediaDecoderController({
    postMessage: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
    isSecureContext: Boolean((self as { isSecureContext?: boolean }).isSecureContext),
    hasWebCodecs: typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function",
  });
  scope.addEventListener("message", (ev: MessageEvent<MainToWorkerMessage>) => {
    if (ev.data && typeof ev.data === "object" && "type" in ev.data) controller.handleMessage(ev.data);
  });
}
