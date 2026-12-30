import ReconnectingWebSocket from "reconnecting-websocket";
import {
  DIRTY_RECT_CODEC,
  extractAvcCodecFromAnnexB,
  hasConfigChanged,
  inspectAnnexB,
  normalizeAnnexBStartCodes,
  parseMediaPacket,
  prepareKeyChunkAnnexB,
  type DecodedFramePacket,
} from "../lib/framing.ts";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";

export type MediaDecoderTier = "webcodecs-hw" | "webcodecs-sw" | "jpeg" | "dirty-rect";
export type MediaRenderPath = "offscreen" | "bitmap-fallback";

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
  | { type: "init"; canvas?: OffscreenCanvas | null; wsUrl?: string; preferredCodec?: string }
  | { type: "connect"; wsUrl: string; preferredCodec?: string }
  | { type: "disconnect" }
  | { type: "sendBinary"; buffer: ArrayBuffer }
  | { type: "sendControl"; message: string }
  | { type: "screenshot"; requestId: string }
  | { type: "dispose" };

export type WorkerToMainMessage =
  | { type: "telemetry"; telemetry: MediaTelemetry }
  | { type: "tier"; tier: MediaDecoderTier; insecureContext: boolean; reason: string | null }
  | { type: "generation"; generation: number; currentUrl?: string }
  | { type: "visualCue"; cue: { kind: "tap" | "swipe"; nx: number; ny: number; nx2?: number; ny2?: number } }
  | { type: "screenshotResult"; requestId: string; blob: Blob | null; error?: string }
  | { type: "frame"; bitmap: ImageBitmap; width: number; height: number }
  | { type: "error"; message: string };

type DirtyRectPacket = Extract<DecodedFramePacket, { kind: "dirty-rect" }>;

const HW_WATCHDOG_MS = 2_000;
const SW_WATCHDOG_MS = 1_500;
const TELEMETRY_INTERVAL_MS = 500;
const IDLE_FPS_MS = 1_500;
const MAX_DIRTY_QUEUE = 600;
const MAX_DIRTY_BYTES = 16 * 1024 * 1024;
const DEFAULT_CODEC = "avc1.42E01E";
const WS_OPEN = 1;

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

function createWorkerRuntime() {
  const isSecure = typeof self !== "undefined" && Boolean((self as { isSecureContext?: boolean }).isSecureContext);
  const hasWebCodecs = typeof VideoDecoder === "function" && typeof EncodedVideoChunk === "function";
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
  let dirtyRectTiles = 0;
  let width = 0;
  let height = 0;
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

  let displayCanvas: OffscreenCanvas | null = null;
  let displayCtx: OffscreenCanvasRenderingContext2D | null = null;
  let backingCanvas: OffscreenCanvas | null = null;
  let backingCtx: OffscreenCanvasRenderingContext2D | null = null;
  let copyScratch: OffscreenCanvas | null = null;
  let copyScratchCtx: OffscreenCanvasRenderingContext2D | null = null;
  let ws: ReconnectingWebSocket | null = null;
  let decoder: VideoDecoder | null = null;
  let dirtyQueue: DirtyRectPacket[] = [];
  let dirtyQueueBytes = 0;
  let drainingDirty = false;
  let dirtyEpoch = 0;

  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let telemetryTimer: ReturnType<typeof setTimeout> | null = null;
  let idleFpsTimer: ReturnType<typeof setInterval> | null = null;

  const post = (msg: WorkerToMainMessage, transfer?: Transferable[]) => {
    (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, transfer ?? []);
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

  const snapshot = (): MediaTelemetry => ({
    fps: currentFps,
    width,
    height,
    tier,
    insecureContext: !isSecure,
    firstFrameAtMs,
    connected,
    droppedPFrames,
    decodedFrames,
    dirtyRectTiles,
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
    post({ type: "tier", tier, insecureContext: !isSecure, reason });
  };

  const sendCtrl = (txt: string) => {
    if (ws?.readyState === WS_OPEN) ws.send(txt);
  };

  const ensureBackingCanvas = (w: number, h: number): OffscreenCanvasRenderingContext2D | null => {
    if (w <= 0 || h <= 0) return null;
    if (!backingCanvas && typeof OffscreenCanvas === "function") {
      backingCanvas = new OffscreenCanvas(w, h);
      backingCtx = backingCanvas.getContext("2d", { alpha: false });
    }
    if (backingCanvas && (backingCanvas.width !== w || backingCanvas.height !== h)) {
      backingCanvas.width = w;
      backingCanvas.height = h;
      backingCtx = backingCanvas.getContext("2d", { alpha: false });
    }
    return backingCtx;
  };

  const resizeDisplayCanvas = (w: number, h: number) => {
    if (w > 0 && h > 0) {
      width = w;
      height = h;
      if (displayCanvas && (displayCanvas.width !== w || displayCanvas.height !== h)) {
        displayCanvas.width = w;
        displayCanvas.height = h;
        displayCtx = displayCanvas.getContext("2d", { alpha: false, desynchronized: true });
      }
    }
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
        resizeDisplayCanvas(w, h);
        displayCtx.drawImage(src, 0, 0);
      } finally {
        src.close();
      }
      recordFrame(w, h);
      return;
    }
    if (isBitmap) {
      recordFrame(w, h);
      post({ type: "frame", bitmap: src as ImageBitmap, width: w, height: h }, [src as ImageBitmap]);
      return;
    }
    void createImageBitmap(src as VideoFrame)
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

  const escalate = (hwReason: string, swReason: string) => {
    if (disposed) return;
    if (tier === "webcodecs-hw") {
      clearTimer("watchdog");
      closeDecoder();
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
    void createImageBitmap(new Blob([copy], { type: isPng ? "image/png" : "image/jpeg" }))
      .then((bm) => drawFrame(bm, bm.width, bm.height, true))
      .catch(() => {})
      .finally(() => {
        jpegBusy = false;
        const next = pendingJpeg;
        pendingJpeg = null;
        if (next && !disposed) decodeJpeg(next);
      });
  };

  const applyCopyRect = (
    ctx: OffscreenCanvasRenderingContext2D,
    canvas: OffscreenCanvas,
    srcX: number,
    srcY: number,
    dstX: number,
    dstY: number,
    w: number,
    h: number,
  ) => {
    if (!rectsOverlap(srcX, srcY, w, h, dstX, dstY, w, h)) {
      ctx.drawImage(canvas, srcX, srcY, w, h, dstX, dstY, w, h);
      return;
    }
    if (!copyScratch) {
      copyScratch = new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
      copyScratchCtx = copyScratch.getContext("2d", { alpha: false });
    }
    if (copyScratch.width < w || copyScratch.height < h) {
      copyScratch.width = Math.max(copyScratch.width, w);
      copyScratch.height = Math.max(copyScratch.height, h);
      copyScratchCtx = copyScratch.getContext("2d", { alpha: false });
    }
    if (copyScratchCtx) {
      copyScratchCtx.drawImage(canvas, srcX, srcY, w, h, 0, 0, w, h);
      ctx.drawImage(copyScratch, 0, 0, w, h, dstX, dstY, w, h);
    }
  };

  const flushDirtyBacking = async (epoch: number) => {
    if (disposed || epoch !== dirtyEpoch || !backingCanvas || width <= 0 || height <= 0) return;
    if (displayCanvas && displayCtx) {
      resizeDisplayCanvas(width, height);
      displayCtx.drawImage(backingCanvas, 0, 0);
      recordFrame(width, height);
      return;
    }
    const bm = await createImageBitmap(backingCanvas);
    if (disposed || epoch !== dirtyEpoch) {
      bm.close();
      return;
    }
    recordFrame(bm.width, bm.height);
    post({ type: "frame", bitmap: bm, width: bm.width, height: bm.height }, [bm]);
  };

  const enqueueDirtyTile = (pkt: DirtyRectPacket) => {
    if (pkt.isRefresh && pkt.isBatchEnd) {
      // Completed single-tile refresh replaces all prior queued tiles.
      dirtyQueue = [pkt];
      dirtyQueueBytes = pkt.tileData.byteLength;
      return;
    }
    dirtyQueue.push(pkt);
    dirtyQueueBytes += pkt.tileData.byteLength;

    if (pkt.isRefresh && pkt.isBatchEnd) return;
    if (pkt.isBatchEnd) {
      // If a full REFRESH..BATCH_END span sits inside dirtyQueue, drop everything before it.
      let refreshStart = -1;
      for (let i = dirtyQueue.length - 1; i >= 0; i--) {
        const cur = dirtyQueue[i]!;
        if (i < dirtyQueue.length - 1 && cur.isBatchEnd) break;
        if (cur.isRefresh) refreshStart = i;
      }
      if (refreshStart > 0) {
        dirtyQueue = dirtyQueue.slice(refreshStart);
        dirtyQueueBytes = dirtyQueue.reduce((acc, t) => acc + t.tileData.byteLength, 0);
      }
    }

    if (dirtyQueue.length > MAX_DIRTY_QUEUE || dirtyQueueBytes > MAX_DIRTY_BYTES) {
      dirtyEpoch += 1;
      dirtyQueue = [];
      dirtyQueueBytes = 0;
      sendCtrl(encodeRequestKeyframeControl());
    }
  };

  const decodeTileBitmap = async (tile: DirtyRectPacket): Promise<ImageBitmap | null> => {
    if (tile.width <= 0 || tile.height <= 0) return null;
    if (tile.codec === DIRTY_RECT_CODEC.COPY_RECT || tile.codec === DIRTY_RECT_CODEC.RAW_RGBA) return null;
    const mime = tile.codec === DIRTY_RECT_CODEC.PNG ? "image/png" : "image/jpeg";
    const copy = new Uint8Array(tile.tileData);
    return createImageBitmap(new Blob([copy], { type: mime }));
  };

  const drainDirtyQueue = async () => {
    if (drainingDirty) return;
    drainingDirty = true;
    try {
      while (dirtyQueue.length > 0 && !disposed) {
        const epoch = dirtyEpoch;
        // Take a contiguous batch up through the next isBatchEnd (or end of queue).
        let endIdx = dirtyQueue.findIndex((t) => t.isBatchEnd);
        if (endIdx < 0) endIdx = dirtyQueue.length - 1;
        const batch = dirtyQueue.splice(0, endIdx + 1);
        for (const t of batch) dirtyQueueBytes = Math.max(0, dirtyQueueBytes - t.tileData.byteLength);

        const decoded: Array<ImageBitmap | null> = await Promise.all(
          batch.map((t) => decodeTileBitmap(t).catch(() => null)),
        );
        if (disposed || epoch !== dirtyEpoch) {
          for (const bm of decoded) bm?.close();
          continue;
        }
        try {
          for (let i = 0; i < batch.length; i++) {
            const tile = batch[i]!;
            const bm = decoded[i];
            decoded[i] = null;
            if (disposed || epoch !== dirtyEpoch) {
              bm?.close();
              continue;
            }
            const neededW = Math.max(width, tile.x + tile.width);
            const neededH = Math.max(height, tile.y + tile.height);
            if (neededW <= 0 || neededH <= 0) {
              bm?.close();
              continue;
            }
            const ctx = ensureBackingCanvas(neededW, neededH);
            if (!ctx || !backingCanvas) {
              bm?.close();
              continue;
            }
            width = neededW;
            height = neededH;

            if (tile.width > 0 && tile.height > 0) {
              if (tile.codec === DIRTY_RECT_CODEC.COPY_RECT) {
                if (!tile.isRefresh) {
                  applyCopyRect(ctx, backingCanvas, tile.srcX ?? 0, tile.srcY ?? 0, tile.x, tile.y, tile.width, tile.height);
                }
              } else if (tile.codec === DIRTY_RECT_CODEC.RAW_RGBA) {
                const expectedLen = tile.width * tile.height * 4;
                if (tile.tileData.byteLength >= expectedLen) {
                  const copy = new Uint8ClampedArray(tile.tileData.subarray(0, expectedLen));
                  ctx.putImageData(new ImageData(copy, tile.width, tile.height), tile.x, tile.y);
                }
              } else if (bm) {
                try {
                  ctx.drawImage(bm, tile.x, tile.y, tile.width, tile.height);
                } finally {
                  bm.close();
                }
              }
              dirtyRectTiles += 1;
            } else {
              bm?.close();
            }

            if (tile.isBatchEnd && !disposed && epoch === dirtyEpoch) {
              await flushDirtyBacking(epoch);
            }
          }
        } catch (err) {
          post({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          for (const bm of decoded) bm?.close();
        }
      }
    } finally {
      drainingDirty = false;
    }
  };

  const onBinaryMessage = (raw: ArrayBuffer | Uint8Array) => {
    if (disposed) return;
    const pkt = parseMediaPacket(raw);
    if (!pkt) return;

    if (pkt.kind === "session") {
      dirtyEpoch += 1;
      dirtyQueue = [];
      dirtyQueueBytes = 0;
      if (pkt.width > 0 && pkt.height > 0) {
        const sameSize = displayCanvas?.width === pkt.width && displayCanvas?.height === pkt.height;
        resizeDisplayCanvas(pkt.width, pkt.height);
        if (pkt.isClientResize && sameSize && displayCtx) {
          displayCtx.clearRect(0, 0, pkt.width, pkt.height);
        }
        if (backingCanvas || tier === "dirty-rect") {
          const bCtx = ensureBackingCanvas(pkt.width, pkt.height);
          if (pkt.isClientResize && bCtx) {
            bCtx.clearRect(0, 0, pkt.width, pkt.height);
          }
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
      if (tier !== "dirty-rect") {
        clearTimer("watchdog");
        closeDecoder();
        configEpoch += 1;
        tier = "dirty-rect";
        fallbackReason = null;
        notifyTier(null);
        emitTelemetry();
      }
      enqueueDirtyTile(pkt);
      void drainDirtyQueue();
      return;
    }

    if (pkt.kind === "jpeg") {
      if (tier !== "jpeg") enterJpeg("server_jpeg_stream");
      decodeJpeg(pkt.payload);
      return;
    }

    if (tier === "jpeg") {
      return;
    }
    if (tier === "dirty-rect") return;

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
      lastIDR = { payload: copy, ptsUs: pkt.ptsUs };
      const insp = inspectAnnexB(copy);
      if (insp.configBytes && hasConfigChanged(cachedConfig, insp.configBytes)) {
        cachedConfig = insp.configBytes;
        lastConfig = insp.configBytes;
        pendingReplay = true;
        configureWebCodecs(insp.codec ?? lastCodec ?? DEFAULT_CODEC);
        return;
      }
      if (!configured || !decoder) {
        pendingReplay = true;
        if (!configuring) configureWebCodecs(insp.codec ?? lastCodec ?? DEFAULT_CODEC);
        return;
      }
      feedKeyChunk(copy, pkt.ptsUs);
      return;
    }

    if (awaitingKeyframe || !configured || !decoder) {
      droppedPFrames += 1;
      return;
    }
    try {
      decoder.decode(new EncodedVideoChunk({ type: "delta", timestamp: pkt.ptsUs, data: pkt.payload }));
    } catch (err) {
      onDecoderError(err);
    }
  };

  const disconnect = () => {
    dirtyEpoch += 1;
    dirtyQueue = [];
    dirtyQueueBytes = 0;
    if (ws) {
      try {
        ws.close(1000, "client_disconnect");
      } catch {
        /* ignore */
      }
      ws = null;
    }
    connected = false;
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
    socket.addEventListener("close", () => {
      if (disposed || ws !== socket) return;
      connected = false;
      emitTelemetry(true);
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
          }
        } catch {
          /* ignore malformed JSON frame */
        }
        return;
      }
      if (ev.data instanceof ArrayBuffer) {
        onBinaryMessage(ev.data);
      } else if (ev.data instanceof Uint8Array) {
        onBinaryMessage(ev.data);
      }
    });
    ws = socket;
  };

  const handleMessage = (msg: MainToWorkerMessage) => {
    switch (msg.type) {
      case "init":
        if (msg.canvas) {
          displayCanvas = msg.canvas;
          displayCtx = msg.canvas.getContext("2d", { alpha: false, desynchronized: true });
        }
        notifyTier(fallbackReason);
        if (msg.wsUrl) connect(msg.wsUrl);
        break;
      case "connect":
        connect(msg.wsUrl);
        break;
      case "disconnect":
        disconnect();
        break;
      case "sendBinary":
        if (ws?.readyState === WS_OPEN) ws.send(msg.buffer);
        break;
      case "sendControl":
        sendCtrl(msg.message);
        break;
      case "screenshot": {
        const target = displayCanvas ?? backingCanvas;
        if (!target || typeof target.convertToBlob !== "function") {
          post({ type: "screenshotResult", requestId: msg.requestId, blob: null, error: "Canvas unavailable" });
          break;
        }
        void target
          .convertToBlob({ type: "image/jpeg", quality: 0.9 })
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
        dirtyQueue = [];
        dirtyQueueBytes = 0;
        backingCanvas = null;
        backingCtx = null;
        copyScratch = null;
        copyScratchCtx = null;
        displayCanvas = null;
        displayCtx = null;
        break;
    }
  };

  return { handleMessage };
}

if (typeof self !== "undefined" && typeof (self as unknown as DedicatedWorkerGlobalScope).postMessage === "function") {
  const runtime = createWorkerRuntime();
  self.addEventListener("message", (ev: MessageEvent<MainToWorkerMessage>) => {
    if (ev.data && typeof ev.data === "object" && "type" in ev.data) {
      runtime.handleMessage(ev.data);
    }
  });
}
