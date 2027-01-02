import {
  extractAvcCodecFromAnnexB,
  hasConfigChanged,
  inspectAnnexB,
  normalizeAnnexBStartCodes,
  prepareKeyChunkAnnexB,
} from "../lib/framing.ts";
import { encodeRequestKeyframeControl } from "../lib/input-codec.ts";
import type { MediaDecoderTier } from "./media-worker-protocol.ts";

const HW_WATCHDOG_MS = 2_000;
const SW_WATCHDOG_MS = 1_500;
const DEFAULT_CODEC = "avc1.42E01E";

export interface VideoDecodersDeps {
  readonly isDisposed: () => boolean;
  readonly isSecureContext: boolean;
  readonly hasWebCodecs: boolean;
  readonly getTier: () => MediaDecoderTier;
  readonly setTier: (tier: MediaDecoderTier, reason: string | null) => void;
  readonly getSize: () => { width: number; height: number };
  readonly getDecodedFrames: () => number;
  readonly resetDecodedFrames: () => void;
  readonly isConnected: () => boolean;
  readonly onFrame: (src: VideoFrame | ImageBitmap, w: number, h: number, isBitmap: boolean) => void;
  readonly onDroppedPFrame: () => void;
  readonly onError: (message: string) => void;
  readonly sendControl: (message: string) => void;
  readonly createImageBitmap: (source: ImageBitmapSource) => Promise<ImageBitmap>;
  readonly emitTelemetry: (force?: boolean) => void;
}

export interface VideoDecoders {
  clearWatchdog(): void;
  closeDecoder(): void;
  clearPendingJpeg(): void;
  setAwaitingKeyframe(awaiting: boolean): void;
  resetForDisconnect(): void;
  applyPreferredH264(): void;
  enterJpeg(reason: string): void;
  enterDirtyRect(reason: string | null): void;
  handleConfig(payload: Uint8Array): void;
  handleKeyframe(payload: Uint8Array, ptsUs: number): void;
  handleDelta(payload: Uint8Array, ptsUs: number): void;
  decodeJpeg(payload: Uint8Array): void;
  dispose(): void;
}

export function createVideoDecoders(deps: VideoDecodersDeps): VideoDecoders {
  let configured = false;
  let configuring = false;
  let awaitingKeyframe = true;
  let pendingReplay = false;
  let jpegBusy = false;
  let configEpoch = 0;
  let fedKeyframes = 0;
  let lastCodec: string | null = null;
  let cachedConfig: Uint8Array | null = null;
  let lastConfig: Uint8Array | null = null;
  let lastIDR: { payload: Uint8Array; ptsUs: number } | null = null;
  let pendingJpeg: Uint8Array | null = null;
  let decoder: VideoDecoder | null = null;
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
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

  const enterJpeg = (reason: string) => {
    clearWatchdog();
    closeDecoder();
    configEpoch += 1;
    deps.setTier("jpeg", reason);
    deps.emitTelemetry();
  };

  const enterDirtyRect = (reason: string | null) => {
    clearWatchdog();
    closeDecoder();
    configEpoch += 1;
    deps.setTier("dirty-rect", reason);
    deps.emitTelemetry();
  };

  const escalate = (hwReason: string, swReason: string) => {
    if (deps.isDisposed()) return;
    const tier = deps.getTier();
    if (tier === "webcodecs-hw") {
      clearWatchdog();
      closeDecoder();
      fedKeyframes = 0;
      deps.resetDecodedFrames();
      awaitingKeyframe = true;
      deps.setTier("webcodecs-sw", hwReason);
      if (lastConfig) {
        cachedConfig = lastConfig;
        pendingReplay = lastIDR !== null;
        configureWebCodecs(lastCodec ?? extractAvcCodecFromAnnexB(lastConfig) ?? DEFAULT_CODEC);
      } else {
        enterJpeg("missing_config_on_sw_fallback");
      }
      deps.emitTelemetry();
    } else if (tier === "webcodecs-sw") {
      enterJpeg(swReason);
    }
  };

  const armWatchdog = () => {
    const tier = deps.getTier();
    if (
      deps.isDisposed() ||
      watchdogTimer !== null ||
      fedKeyframes < 1 ||
      deps.getDecodedFrames() > 0 ||
      tier === "jpeg" ||
      tier === "dirty-rect"
    ) {
      return;
    }
    const expectedTier = tier;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = null;
      if (deps.isDisposed() || deps.getDecodedFrames() > 0 || deps.getTier() !== expectedTier) return;
      if (expectedTier === "webcodecs-hw") escalate("hw_zero_frame_watchdog", "sw_zero_frame_watchdog");
      else enterJpeg("sw_zero_frame_watchdog");
    }, expectedTier === "webcodecs-hw" ? HW_WATCHDOG_MS : SW_WATCHDOG_MS);
    (watchdogTimer as { unref?: () => void }).unref?.();
  };

  const onDecoderError = (err: unknown) => {
    if (deps.isDisposed()) return;
    const tier = deps.getTier();
    if (tier === "webcodecs-hw" || tier === "webcodecs-sw") {
      escalate("hw_decoder_error", "sw_decoder_error");
    } else {
      deps.onError(err instanceof Error ? err.message : String(err));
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
    const tier = deps.getTier();
    if (deps.isDisposed() || !deps.hasWebCodecs || tier === "jpeg" || tier === "dirty-rect") return;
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
        if (deps.isDisposed() || myEpoch !== configEpoch) return;
        if (!sup.supported) {
          configuring = false;
          escalate("hw_codec_unsupported", "sw_codec_unsupported");
          return;
        }
        if (!decoder || decoder.state === "closed") {
          decoder = new VideoDecoder({
            output: (f) => {
              const cur = deps.getSize();
              deps.onFrame(f, f.displayWidth || f.codedWidth || cur.width, f.displayHeight || f.codedHeight || cur.height, false);
            },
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
        if (!deps.isDisposed() && myEpoch === configEpoch) {
          configuring = false;
          escalate("hw_support_check_failed", "sw_support_check_failed");
        }
      });
  };

  const applyPreferredH264 = () => {
    if (deps.isSecureContext && deps.hasWebCodecs) {
      clearWatchdog();
      closeDecoder();
      configEpoch += 1;
      fedKeyframes = 0;
      deps.resetDecodedFrames();
      awaitingKeyframe = true;
      deps.setTier("webcodecs-hw", null);
      if (lastConfig) {
        cachedConfig = lastConfig;
        pendingReplay = lastIDR !== null;
        configureWebCodecs(lastCodec ?? extractAvcCodecFromAnnexB(lastConfig) ?? DEFAULT_CODEC);
      } else if (deps.isConnected()) {
        deps.sendControl(encodeRequestKeyframeControl());
      }
      deps.emitTelemetry(true);
      return;
    }
    enterJpeg(deps.isSecureContext ? "videodecoder_unavailable" : "insecure_context");
  };

  const handleConfig = (payload: Uint8Array) => {
    const insp = inspectAnnexB(payload);
    const norm = insp.configBytes ?? normalizeAnnexBStartCodes(payload);
    if (!norm.byteLength) return;
    const changed = hasConfigChanged(cachedConfig, norm);
    cachedConfig = norm;
    lastConfig = norm;
    if ((!configured && !configuring) || changed) {
      awaitingKeyframe = true;
      configureWebCodecs(insp.codec ?? extractAvcCodecFromAnnexB(norm) ?? DEFAULT_CODEC);
    }
  };

  const handleKeyframe = (payload: Uint8Array, ptsUs: number) => {
    if (!cachedConfig) return;
    const copy = new Uint8Array(payload);
    const insp = inspectAnnexB(copy);
    if (insp.hasIdr) lastIDR = { payload: copy, ptsUs };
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
    feedKeyChunk(copy, ptsUs);
  };

  const handleDelta = (payload: Uint8Array, ptsUs: number) => {
    if (!cachedConfig || awaitingKeyframe || !configured || !decoder) {
      deps.onDroppedPFrame();
      return;
    }
    try {
      const normalized = normalizeAnnexBStartCodes(payload);
      if (!normalized.byteLength) return;
      decoder.decode(new EncodedVideoChunk({ type: "delta", timestamp: ptsUs, data: normalized }));
    } catch (err) {
      onDecoderError(err);
    }
  };

  const decodeJpeg = (payload: Uint8Array) => {
    if (deps.isDisposed() || !payload.byteLength) return;
    const copy = new Uint8Array(payload);
    if (jpegBusy) {
      pendingJpeg = copy;
      return;
    }
    jpegBusy = true;
    const isPng =
      copy.byteLength >= 4 && copy[0] === 0x89 && copy[1] === 0x50 && copy[2] === 0x4e && copy[3] === 0x47;
    void deps
      .createImageBitmap(new Blob([copy], { type: isPng ? "image/png" : "image/jpeg" }))
      .then((bm) => deps.onFrame(bm, bm.width, bm.height, true))
      .catch(() => {})
      .finally(() => {
        jpegBusy = false;
        const next = pendingJpeg;
        pendingJpeg = null;
        if (next && !deps.isDisposed()) decodeJpeg(next);
      });
  };

  const dispose = () => {
    clearWatchdog();
    closeDecoder();
    pendingJpeg = null;
    lastIDR = null;
    cachedConfig = null;
    lastConfig = null;
    configuring = false;
    configured = false;
  };

  return {
    clearWatchdog,
    closeDecoder,
    clearPendingJpeg: () => {
      pendingJpeg = null;
    },
    setAwaitingKeyframe: (awaiting) => {
      awaitingKeyframe = awaiting;
    },
    resetForDisconnect: () => {
      clearWatchdog();
      fedKeyframes = 0;
    },
    applyPreferredH264,
    enterJpeg,
    enterDirtyRect,
    handleConfig,
    handleKeyframe,
    handleDelta,
    decodeJpeg,
    dispose,
  };
}
