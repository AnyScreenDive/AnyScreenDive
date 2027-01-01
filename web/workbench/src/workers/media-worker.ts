import ReconnectingWebSocket from "reconnecting-websocket";
import {
  extractAvcCodecFromAnnexB,
  hasConfigChanged,
  inspectAnnexB,
  normalizeAnnexBStartCodes,
  parseMediaPacket,
  prepareKeyChunkAnnexB,
} from "../lib/framing.ts";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";
import {
  createDirtyRectRenderer,
  type MediaCanvasContextLike,
  type MediaCanvasLike,
} from "./dirty-rect-renderer.ts";

export type { MediaCanvasContextLike, MediaCanvasLike };
export type MediaDecoderTier = "webcodecs-hw" | "webcodecs-sw" | "jpeg" | "dirty-rect";
export type MediaRenderPath = "offscreen" | "bitmap-fallback";
export type PreferredMediaCodec = "h264" | "jpeg" | "dirty-rect";

export interface MediaTelemetry {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly tier: MediaDecoderTier;
  readonly insecureContext: boolean;
  readonly firstFrameAtMs: number | null;
  readonly connected: boolean;
  readonly droppedPFrames: number;
  readonly decodedFrames: number;
  readonly dirtyRectTiles: number;
  readonly renderPath: MediaRenderPath;
  readonly fallbackReason: string | null;
}

export type MainToWorkerMessage =
  | {
      type: "init";
      canvas?: MediaCanvasLike | null;
      wsUrl?: string;
      preferredCodec?: string;
      cssWidth?: number;
      cssHeight?: number;
      dpr?: number;
    }
  | { type: "connect"; wsUrl: string; preferredCodec?: string }
  | { type: "disconnect" }
  | { type: "resize"; cssWidth: number; cssHeight: number; dpr: number }
  | { type: "setCodec"; codec: PreferredMediaCodec }
  | { type: "sendBinary"; buffer: ArrayBuffer }
  | { type: "sendControl"; message: string }
  | { type: "screenshot"; requestId: string }
  | { type: "dispose" };

export interface NavigationMeta {
  readonly navigatingUrl?: string;
  readonly navigationState?: "loading" | "idle" | "failed";
  readonly navigationError?: string;
}

export type WorkerToMainMessage =
  | { type: "telemetry"; telemetry: MediaTelemetry }
  | { type: "tier"; tier: MediaDecoderTier; insecureContext: boolean; reason: string | null }
  | ({ type: "generation"; generation: number; currentUrl?: string } & NavigationMeta)
  | { type: "visualCue"; cue: { kind: "tap" | "swipe"; nx: number; ny: number; nx2?: number; ny2?: number } }
  | { type: "screenshotResult"; requestId: string; blob: Blob | null; error?: string }
  | { type: "frame"; bitmap: ImageBitmap; width: number; height: number }
  | { type: "error"; message: string };

export type MediaCanvasSizingMode = "viewport" | "frame";
export type MediaScreenshotMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface MediaDecoderDeps {
  readonly postMessage: (msg: WorkerToMainMessage, transfer?: Transferable[]) => void;
  readonly isSecureContext?: boolean;
  readonly hasWebCodecs?: boolean;
  readonly createCanvas?: (width: number, height: number) => MediaCanvasLike | null;
  readonly createImageBitmap?: (source: ImageBitmapSource) => Promise<ImageBitmap>;
  readonly createImageData?: (data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number) => ImageData;
  readonly sendControl?: (message: string) => void;
  readonly canvasSizingMode?: MediaCanvasSizingMode;
  readonly screenshotMimeType?: MediaScreenshotMimeType;
  readonly onModeSwitch?: (tier: MediaDecoderTier, reason: string | null) => void;
  readonly stopReconnectOnNormalClose?: boolean;
}

export interface MediaDecoderController {
  handleMessage(msg: MainToWorkerMessage): void;
  onBinaryMessage(raw: ArrayBuffer | Uint8Array): void;
  setConnected(connected: boolean): void;
  getTelemetry(): MediaTelemetry;
  dispose(): void;
}

const HW_WATCHDOG_MS = 2_000;
const SW_WATCHDOG_MS = 1_500;
const TELEMETRY_INTERVAL_MS = 500;
const IDLE_FPS_MS = 1_500;
const DEFAULT_CODEC = "avc1.42E01E";
const WS_OPEN = 1;

function parsePreferredCodec(raw?: string): PreferredMediaCodec | null {
  if (raw === "h264" || raw === "jpeg" || raw === "dirty-rect") return raw;
  return null;
}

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
    deps.createImageBitmap ??
    ((source: ImageBitmapSource) => createImageBitmap(source));
  const createImgData =
    deps.createImageData ??
    ((data: Uint8ClampedArray<ArrayBuffer>, w: number, h: number) => new ImageData(data, w, h));

  const initialTier: MediaDecoderTier = isSecure && hasWebCodecs ? "webcodecs-hw" : "jpeg";

  let disposed = false;
  let connected = false;
  let configured = false;
  let configuring = false;
  let awaitingKeyframe = true;
  let pendingReplay = false;
  let jpegBusy = false;
  let configEpoch = 0;
  let fedKeyframes = 0;
  let decodedFrames = 0;
  let droppedPFrames = 0;
  let width = 0;
  let height = 0;
  let sessionWidth = 0;
  let sessionHeight = 0;
  let viewportCssWidth = 0;
  let viewportCssHeight = 0;
  let viewportDpr = 1;
  let fpsWindowFrames = 0;
  let currentFps = 0;
  let fpsWindowStartMs = performance.now();
  let lastFrameAtMs = 0;
  let lastTelemetrySentMs = -Infinity;
  let firstFrameAtMs: number | null = null;
  let tier: MediaDecoderTier = initialTier;
  let fallbackReason: string | null =
    initialTier === "jpeg" ? (isSecure ? "videodecoder_unavailable" : "insecure_context") : null;
  let lastTierKey = "";
  let lastCodec: string | null = null;
  let cachedConfig: Uint8Array | null = null;
  let lastConfig: Uint8Array | null = null;
  let lastIDR: { payload: Uint8Array; ptsUs: number } | null = null;
  let pendingJpeg: Uint8Array | null = null;

  let displayCanvas: MediaCanvasLike | null = null;
  let displayCtx: MediaCanvasContextLike | null = null;
  let lastFrameCanvas: MediaCanvasLike | null = null;
  let lastFrameCtx: MediaCanvasContextLike | null = null;
  let ws: ReconnectingWebSocket | null = null;
  let decoder: VideoDecoder | null = null;

  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let telemetryTimer: ReturnType<typeof setTimeout> | null = null;
  let idleFpsTimer: ReturnType<typeof setInterval> | null = null;

  const post = (msg: WorkerToMainMessage, transfer?: Transferable[]) => {
    deps.postMessage(msg, transfer ?? []);
  };

  const clearTimer = (kind: "watchdog" | "telemetry" | "idle") => {
    if (kind === "watchdog" && watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    } else if (kind === "telemetry" && telemetryTimer !== null) {
      clearTimeout(telemetryTimer);
      telemetryTimer = null;
    } else if (kind === "idle" && idleFpsTimer !== null) {
      clearInterval(idleFpsTimer);
      idleFpsTimer = null;
    }
  };

  const sendCtrl = (txt: string) => {
    if (deps.sendControl) {
      deps.sendControl(txt);
      return;
    }
    if (ws?.readyState === WS_OPEN) ws.send(txt);
  };

  const syncDisplayCanvasSize = (frameW: number, frameH: number): { dw: number; dh: number } | null => {
    if (!displayCanvas) return null;
    const hasViewport = viewportCssWidth > 0 && viewportCssHeight > 0 && viewportDpr > 0;
    let targetW: number;
    let targetH: number;
    if (canvasSizingMode === "viewport") {
      // Viewport backing is bound strictly to CSS size x DPR; wait for resize rather than
      // rebuilding from transient stream frame dimensions.
      if (!hasViewport) return null;
      targetW = Math.max(1, Math.round(viewportCssWidth * viewportDpr));
      targetH = Math.max(1, Math.round(viewportCssHeight * viewportDpr));
    } else {
      if (frameW <= 0 || frameH <= 0) return null;
      targetW = Math.max(1, Math.round(frameW));
      targetH = Math.max(1, Math.round(frameH));
    }
    if (displayCanvas.width !== targetW || displayCanvas.height !== targetH) {
      displayCanvas.width = targetW;
      displayCanvas.height = targetH;
      displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
    }
    return { dw: targetW, dh: targetH };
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
      const sized = syncDisplayCanvasSize(w, h);
      if (sized && displayCtx) {
        displayCtx.drawImage(backing, 0, 0, sized.dw, sized.dh);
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

  const snapshot = (): MediaTelemetry => ({
    fps: currentFps,
    width: sessionWidth > 0 ? sessionWidth : width,
    height: sessionHeight > 0 ? sessionHeight : height,
    tier,
    insecureContext: !isSecure,
    firstFrameAtMs,
    connected,
    droppedPFrames,
    decodedFrames,
    dirtyRectTiles: dirtyRenderer.getTileCount(),
    renderPath: displayCanvas && displayCtx ? "offscreen" : "bitmap-fallback",
    fallbackReason,
  });

  const emitTelemetry = (force = false) => {
    if (disposed) return;
    const now = performance.now();
    const elapsed = now - lastTelemetrySentMs;
    if (!force && elapsed < TELEMETRY_INTERVAL_MS) {
      if (telemetryTimer === null) {
        telemetryTimer = setTimeout(() => {
          telemetryTimer = null;
          emitTelemetry(true);
        }, Math.max(1, TELEMETRY_INTERVAL_MS - elapsed));
      }
      return;
    }
    clearTimer("telemetry");
    if (now - fpsWindowStartMs >= 250) {
      currentFps = Math.round((fpsWindowFrames * 1000) / (now - fpsWindowStartMs));
      fpsWindowFrames = 0;
      fpsWindowStartMs = now;
    }
    lastTelemetrySentMs = now;
    post({ type: "telemetry", telemetry: snapshot() });
  };

  const notifyTier = (reason: string | null) => {
    if (disposed) return;
    const key = `${tier}:${!isSecure}:${reason ?? ""}`;
    if (key === lastTierKey) return;
    lastTierKey = key;
    deps.onModeSwitch?.(tier, reason);
    post({ type: "tier", tier, insecureContext: !isSecure, reason });
  };

  const applyViewportSize = (cssWidth?: number, cssHeight?: number, dpr?: number) => {
    if (
      typeof cssWidth !== "number" ||
      !Number.isFinite(cssWidth) ||
      cssWidth <= 0 ||
      typeof cssHeight !== "number" ||
      !Number.isFinite(cssHeight) ||
      cssHeight <= 0 ||
      typeof dpr !== "number" ||
      !Number.isFinite(dpr) ||
      dpr <= 0
    ) {
      return;
    }
    viewportCssWidth = cssWidth;
    viewportCssHeight = cssHeight;
    viewportDpr = dpr;
    if (!displayCanvas || canvasSizingMode !== "viewport") return;
    const targetW = Math.max(1, Math.round(cssWidth * dpr));
    const targetH = Math.max(1, Math.round(cssHeight * dpr));
    if (displayCanvas.width === targetW && displayCanvas.height === targetH) return;
    displayCanvas.width = targetW;
    displayCanvas.height = targetH;
    displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
    const backing = dirtyRenderer.getBackingCanvas();
    if (backing) {
      displayCtx?.drawImage(backing, 0, 0, targetW, targetH);
      return;
    }
    if (lastFrameCanvas) {
      displayCtx?.drawImage(lastFrameCanvas, 0, 0, targetW, targetH);
      if (decodedFrames === 0 && connected) recordFrame(lastFrameCanvas.width, lastFrameCanvas.height);
    }
  };

  const cacheLastFrame = (src: VideoFrame | ImageBitmap, w: number, h: number) => {
    if (w <= 0 || h <= 0) return;
    if (!lastFrameCanvas || lastFrameCanvas.width !== w || lastFrameCanvas.height !== h) {
      lastFrameCanvas = createCanvas(w, h);
      if (lastFrameCanvas) {
        lastFrameCanvas.width = w;
        lastFrameCanvas.height = h;
        lastFrameCtx = lastFrameCanvas.getContext("2d", { alpha: false });
      }
    }
    if (lastFrameCanvas && lastFrameCtx) lastFrameCtx.drawImage(src, 0, 0, w, h);
  };

  const closeDecoder = () => {
    configured = false;
    configuring = false;
    if (!decoder) return;
    try {
      if (decoder.state !== "closed") decoder.close();
    } catch {
      /* ignore close errors */
    }
    decoder = null;
  };

  const recordFrame = (w: number, h: number) => {
    clearTimer("watchdog");
    const now = performance.now();
    lastFrameAtMs = now;
    decodedFrames += 1;
    fpsWindowFrames += 1;
    if (firstFrameAtMs === null) firstFrameAtMs = now;
    if (w > 0 && h > 0) {
      width = w;
      height = h;
    }
    if (!disposed && idleFpsTimer === null) {
      idleFpsTimer = setInterval(() => {
        if (disposed) {
          clearTimer("idle");
          return;
        }
        if (performance.now() - lastFrameAtMs >= IDLE_FPS_MS) {
          clearTimer("idle");
          if (currentFps > 0 || fpsWindowFrames > 0) {
            currentFps = 0;
            fpsWindowFrames = 0;
            fpsWindowStartMs = performance.now();
            emitTelemetry(true);
          }
        }
      }, 500);
    }
    emitTelemetry();
  };

  const drawFrame = (src: VideoFrame | ImageBitmap, w: number, h: number, isBitmap: boolean) => {
    if (disposed) {
      src.close();
      return;
    }
    if (displayCanvas && displayCtx) {
      try {
        const sized = syncDisplayCanvasSize(w, h);
        if (sized && displayCtx) displayCtx.drawImage(src, 0, 0, sized.dw, sized.dh);
        cacheLastFrame(src, w, h);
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

  const enterJpeg = (reason: string) => {
    clearTimer("watchdog");
    closeDecoder();
    configEpoch += 1;
    tier = "jpeg";
    fallbackReason = reason;
    notifyTier(reason);
    emitTelemetry();
  };

  const enterDirtyRect = (reason: string | null) => {
    clearTimer("watchdog");
    closeDecoder();
    configEpoch += 1;
    tier = "dirty-rect";
    fallbackReason = reason;
    notifyTier(reason);
    emitTelemetry();
  };

  const applyPreferredCodec = (codec: PreferredMediaCodec) => {
    if (codec === "jpeg") {
      enterJpeg("preferred_codec");
      return;
    }
    if (codec === "dirty-rect") {
      enterDirtyRect(null);
      return;
    }
    if (isSecure && hasWebCodecs) {
      clearTimer("watchdog");
      closeDecoder();
      configEpoch += 1;
      fedKeyframes = 0;
      decodedFrames = 0;
      tier = "webcodecs-hw";
      fallbackReason = null;
      awaitingKeyframe = true;
      notifyTier(null);
      if (lastConfig) {
        cachedConfig = lastConfig;
        pendingReplay = lastIDR !== null;
        configureWebCodecs(lastCodec ?? extractAvcCodecFromAnnexB(lastConfig) ?? DEFAULT_CODEC);
      } else if (connected) {
        sendCtrl(encodeRequestKeyframeControl());
      }
      emitTelemetry(true);
      return;
    }
    enterJpeg(isSecure ? "videodecoder_unavailable" : "insecure_context");
  };

  const escalate = (hwReason: string, swReason: string) => {
    if (disposed) return;
    if (tier === "webcodecs-hw") {
      clearTimer("watchdog");
      closeDecoder();
      fedKeyframes = 0;
      decodedFrames = 0;
      tier = "webcodecs-sw";
      fallbackReason = hwReason;
      awaitingKeyframe = true;
      notifyTier(hwReason);
      if (lastConfig) {
        cachedConfig = lastConfig;
        pendingReplay = lastIDR !== null;
        configureWebCodecs(lastCodec ?? extractAvcCodecFromAnnexB(lastConfig) ?? DEFAULT_CODEC);
      } else {
        enterJpeg("missing_config_on_sw_fallback");
      }
      emitTelemetry();
    } else if (tier === "webcodecs-sw") {
      enterJpeg(swReason);
    }
  };

  const armWatchdog = () => {
    if (disposed || watchdogTimer !== null || fedKeyframes < 1 || decodedFrames > 0 || tier === "jpeg" || tier === "dirty-rect") {
      return;
    }
    const expectedTier = tier;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (disposed || decodedFrames > 0 || tier !== expectedTier) return;
      if (expectedTier === "webcodecs-hw") escalate("hw_zero_frame_watchdog", "sw_zero_frame_watchdog");
      else enterJpeg("sw_zero_frame_watchdog");
    }, expectedTier === "webcodecs-hw" ? HW_WATCHDOG_MS : SW_WATCHDOG_MS);
  };

  const onDecoderError = (err: unknown) => {
    if (disposed) return;
    if (tier === "webcodecs-hw" || tier === "webcodecs-sw") {
      escalate("hw_decoder_error", "sw_decoder_error");
    } else {
      post({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const feedKeyChunk = (payload: Uint8Array, ptsUs: number): boolean => {
    if (!decoder || !configured || !cachedConfig) return false;
    const prep = prepareKeyChunkAnnexB(cachedConfig, payload);
    if (!prep.hasIdr) return false;
    try {
      decoder.decode(new EncodedVideoChunk({ type: "key", timestamp: ptsUs, data: prep.data }));
      fedKeyframes += 1;
      awaitingKeyframe = false;
      armWatchdog();
      return true;
    } catch (err) {
      onDecoderError(err);
      return false;
    }
  };

  const configureWebCodecs = (codec: string) => {
    if (disposed || !hasWebCodecs || tier === "jpeg" || tier === "dirty-rect") return;
    const myEpoch = ++configEpoch;
    const cfg: VideoDecoderConfig = {
      codec,
      optimizeForLatency: true,
      hardwareAcceleration: tier === "webcodecs-hw" ? "prefer-hardware" : "prefer-software",
    };
    configuring = true;
    configured = false;
    lastCodec = codec;
    void VideoDecoder.isConfigSupported(cfg)
      .then((sup) => {
        if (disposed || myEpoch !== configEpoch) return;
        if (!sup.supported) {
          configuring = false;
          escalate("hw_codec_unsupported", "sw_codec_unsupported");
          return;
        }
        if (!decoder || decoder.state === "closed") {
          decoder = new VideoDecoder({
            output: (f) => drawFrame(f, f.displayWidth || f.codedWidth || width, f.displayHeight || f.codedHeight || height, false),
            error: onDecoderError,
          });
        }
        try {
          decoder.configure(cfg);
          configuring = false;
          configured = true;
          awaitingKeyframe = true;
          if (pendingReplay && lastIDR) {
            pendingReplay = false;
            feedKeyChunk(lastIDR.payload, lastIDR.ptsUs);
          }
        } catch (err) {
          configuring = false;
          onDecoderError(err);
        }
      })
      .catch(() => {
        if (!disposed && myEpoch === configEpoch) {
          configuring = false;
          escalate("hw_support_check_failed", "sw_support_check_failed");
        }
      });
  };

  const decodeJpeg = (payload: Uint8Array) => {
    if (disposed || !payload.byteLength) return;
    const copy = new Uint8Array(payload);
    if (jpegBusy) {
      pendingJpeg = copy;
      return;
    }
    jpegBusy = true;
    const isPng = copy.byteLength >= 4 && copy[0] === 0x89 && copy[1] === 0x50 && copy[2] === 0x4e && copy[3] === 0x47;
    void createBitmap(new Blob([copy], { type: isPng ? "image/png" : "image/jpeg" }))
      .then((bm) => drawFrame(bm, bm.width, bm.height, true))
      .catch(() => {})
      .finally(() => {
        jpegBusy = false;
        const next = pendingJpeg;
        pendingJpeg = null;
        if (next && !disposed) decodeJpeg(next);
      });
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
        const sameSize = displayCanvas?.width === pkt.width && displayCanvas?.height === pkt.height;
        syncDisplayCanvasSize(pkt.width, pkt.height);
        if (pkt.isClientResize && sameSize && displayCanvas && displayCtx) {
          displayCtx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
        }
        if (dimsChanged || pkt.isClientResize) {
          dirtyRenderer.handleSessionResize(pkt.width, pkt.height, pkt.isClientResize);
        }
        if (pkt.isClientResize) {
          pendingJpeg = null;
          if (tier === "webcodecs-hw" || tier === "webcodecs-sw") {
            awaitingKeyframe = true;
          }
        }
        emitTelemetry();
      }
      return;
    }

    if (pkt.kind === "dirty-rect") {
      if (tier !== "dirty-rect") enterDirtyRect(null);
      dirtyRenderer.enqueue(pkt);
      void dirtyRenderer.drain();
      return;
    }

    if (pkt.kind === "jpeg") {
      if (tier !== "jpeg") enterJpeg("server_jpeg_stream");
      decodeJpeg(pkt.payload);
      return;
    }

    if (tier === "jpeg" || tier === "dirty-rect") return;

    if (pkt.kind === "config") {
      const insp = inspectAnnexB(pkt.payload);
      const norm = insp.configBytes ?? normalizeAnnexBStartCodes(pkt.payload);
      if (!norm.byteLength) return;
      const changed = hasConfigChanged(cachedConfig, norm);
      cachedConfig = norm;
      lastConfig = norm;
      if ((!configured && !configuring) || changed) {
        awaitingKeyframe = true;
        configureWebCodecs(insp.codec ?? extractAvcCodecFromAnnexB(norm) ?? DEFAULT_CODEC);
      }
      return;
    }

    if (!cachedConfig) {
      if (pkt.kind === "delta") droppedPFrames += 1;
      return;
    }

    if (pkt.kind === "keyframe") {
      const copy = new Uint8Array(pkt.payload);
      const insp = inspectAnnexB(copy);
      if (insp.hasIdr) lastIDR = { payload: copy, ptsUs: pkt.ptsUs };
      if (insp.configBytes && hasConfigChanged(cachedConfig, insp.configBytes)) {
        cachedConfig = insp.configBytes;
        lastConfig = insp.configBytes;
        pendingReplay = lastIDR !== null;
        configureWebCodecs(insp.codec ?? lastCodec ?? DEFAULT_CODEC);
        return;
      }
      if (!configured || !decoder) {
        if (insp.hasIdr) pendingReplay = true;
        if (!configuring) configureWebCodecs(insp.codec ?? lastCodec ?? DEFAULT_CODEC);
        return;
      }
      if (!insp.hasIdr) return;
      feedKeyChunk(copy, pkt.ptsUs);
      return;
    }

    if (awaitingKeyframe || !configured || !decoder) {
      droppedPFrames += 1;
      return;
    }
    try {
      const normalized = normalizeAnnexBStartCodes(pkt.payload);
      if (!normalized.byteLength) return;
      decoder.decode(new EncodedVideoChunk({ type: "delta", timestamp: pkt.ptsUs, data: normalized }));
    } catch (err) {
      onDecoderError(err);
    }
  };

  const setConnected = (next: boolean) => {
    if (disposed) return;
    connected = next;
    if (!next) {
      clearTimer("idle");
      currentFps = 0;
      fpsWindowFrames = 0;
      fpsWindowStartMs = performance.now();
    } else {
      awaitingKeyframe = true;
    }
    emitTelemetry(true);
  };

  const disconnect = () => {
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
    clearTimer("idle");
    clearTimer("watchdog");
    fedKeyframes = 0;
    decodedFrames = 0;
    currentFps = 0;
    fpsWindowFrames = 0;
    fpsWindowStartMs = performance.now();
    emitTelemetry(true);
  };

  const connect = (wsUrl: string) => {
    disconnect();
    const socket = new ReconnectingWebSocket(wsUrl, undefined, {
      minReconnectionDelay: 500,
      maxReconnectionDelay: 8_000,
      reconnectionDelayGrowFactor: 1.5,
    });
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (disposed || ws !== socket) return;
      connected = true;
      awaitingKeyframe = true;
      sendCtrl(encodeRequestKeyframeControl());
      emitTelemetry(true);
    });
    socket.addEventListener("close", (ev) => {
      if (disposed || ws !== socket) return;
      const reason = typeof ev.reason === "string" ? ev.reason.trim() : "";
      if (stopReconnectOnNormalClose && ev.code === 1000) {
        socket.close(1000, reason || "normal_close");
      }
      if (ev.code === 1011 && reason) {
        post({ type: "error", message: reason });
      }
      setConnected(false);
    });
    socket.addEventListener("message", (ev) => {
      if (disposed || ws !== socket) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as Record<string, unknown>;
          if (msg.type === "generation" && typeof msg.generation === "number") {
            post({
              type: "generation",
              generation: msg.generation,
              currentUrl: typeof msg.currentUrl === "string" ? msg.currentUrl : undefined,
              ...(typeof msg.navigatingUrl === "string" ? { navigatingUrl: msg.navigatingUrl } : {}),
              ...(msg.navigationState === "loading" || msg.navigationState === "idle" || msg.navigationState === "failed"
                ? { navigationState: msg.navigationState }
                : {}),
              ...(typeof msg.navigationError === "string" ? { navigationError: msg.navigationError } : {}),
            });
          } else if (
            msg.type === "visual_cue" &&
            (msg.kind === "tap" || msg.kind === "swipe") &&
            typeof msg.nx === "number" &&
            typeof msg.ny === "number"
          ) {
            post({
              type: "visualCue",
              cue: {
                kind: msg.kind,
                nx: msg.nx,
                ny: msg.ny,
                ...(typeof msg.nx2 === "number" ? { nx2: msg.nx2 } : {}),
                ...(typeof msg.ny2 === "number" ? { ny2: msg.ny2 } : {}),
              },
            });
          } else if (
            msg.type === "error" &&
            msg.recoverable !== true &&
            typeof msg.message === "string" &&
            msg.message.trim()
          ) {
            post({ type: "error", message: msg.message.trim() });
          }
        } catch {
          /* ignore malformed JSON frame */
        }
        return;
      }
      if (ev.data instanceof ArrayBuffer || ev.data instanceof Uint8Array) {
        onBinaryMessage(ev.data);
      }
    });
    ws = socket;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimer("watchdog");
    clearTimer("telemetry");
    clearTimer("idle");
    disconnect();
    closeDecoder();
    pendingJpeg = null;
    lastIDR = null;
    cachedConfig = null;
    lastConfig = null;
    configuring = false;
    configured = false;
    viewportCssWidth = 0;
    viewportCssHeight = 0;
    viewportDpr = 1;
    dirtyRenderer.dispose();
    displayCanvas = null;
    displayCtx = null;
    lastFrameCanvas = null;
    lastFrameCtx = null;
  };

  const handleMessage = (msg: MainToWorkerMessage) => {
    switch (msg.type) {
      case "init": {
        if (msg.canvas) {
          displayCanvas = msg.canvas;
          displayCtx = null;
        }
        applyViewportSize(msg.cssWidth, msg.cssHeight, msg.dpr);
        if (displayCanvas && !displayCtx) {
          displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
        }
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
        disconnect();
        break;
      case "resize":
        applyViewportSize(msg.cssWidth, msg.cssHeight, msg.dpr);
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
      case "screenshot": {
        const backing = dirtyRenderer.getBackingCanvas();
        const target =
          tier === "dirty-rect" && backing && typeof backing.convertToBlob === "function"
            ? backing
            : displayCanvas && typeof displayCanvas.convertToBlob === "function"
              ? displayCanvas
              : backing;
        if (!target || typeof target.convertToBlob !== "function") {
          post({ type: "screenshotResult", requestId: msg.requestId, blob: null, error: "Canvas unavailable" });
          break;
        }
        const blobOpts =
          screenshotMimeType === "image/png"
            ? { type: screenshotMimeType }
            : { type: screenshotMimeType, quality: 0.9 };
        void target
          .convertToBlob(blobOpts)
          .then((blob) => post({ type: "screenshotResult", requestId: msg.requestId, blob }))
          .catch((err) =>
            post({
              type: "screenshotResult",
              requestId: msg.requestId,
              blob: null,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        break;
      }
      case "dispose":
        dispose();
        break;
    }
  };

  return {
    handleMessage,
    onBinaryMessage,
    setConnected,
    getTelemetry: snapshot,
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
    if (ev.data && typeof ev.data === "object" && "type" in ev.data) {
      controller.handleMessage(ev.data);
    }
  });
}
