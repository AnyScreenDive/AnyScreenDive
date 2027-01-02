import type { MediaCanvasContextLike, MediaCanvasLike } from "./dirty-rect-renderer.ts";

export type { MediaCanvasContextLike, MediaCanvasLike };

export type MediaDecoderTier = "webcodecs-hw" | "webcodecs-sw" | "jpeg" | "dirty-rect";
export type MediaRenderPath = "offscreen" | "bitmap-fallback";
export type PreferredMediaCodec = "h264" | "jpeg" | "dirty-rect";
export type WorkerStreamStatus = "reconnecting" | "protected_screen" | "decode_stalled";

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
  readonly streamStatus?: WorkerStreamStatus | null;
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
  | { type: "streamStatus"; status: WorkerStreamStatus | null; reason?: string }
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

export type ParsedStreamTextMessage =
  | { readonly kind: "generation"; readonly message: Extract<WorkerToMainMessage, { type: "generation" }> }
  | { readonly kind: "visualCue"; readonly message: Extract<WorkerToMainMessage, { type: "visualCue" }> }
  | { readonly kind: "protected_screen"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export function parsePreferredCodec(raw?: string): PreferredMediaCodec | null {
  if (raw === "h264" || raw === "jpeg" || raw === "dirty-rect") return raw;
  return null;
}

export function parseStreamTextMessage(raw: string): ParsedStreamTextMessage | null {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    msg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  if (msg.type === "generation" && typeof msg.generation === "number") {
    return {
      kind: "generation",
      message: {
        type: "generation",
        generation: msg.generation,
        currentUrl: typeof msg.currentUrl === "string" ? msg.currentUrl : undefined,
        ...(typeof msg.navigatingUrl === "string" ? { navigatingUrl: msg.navigatingUrl } : {}),
        ...(msg.navigationState === "loading" || msg.navigationState === "idle" || msg.navigationState === "failed"
          ? { navigationState: msg.navigationState }
          : {}),
        ...(typeof msg.navigationError === "string" ? { navigationError: msg.navigationError } : {}),
      },
    };
  }

  if (
    msg.type === "visual_cue" &&
    (msg.kind === "tap" || msg.kind === "swipe") &&
    typeof msg.nx === "number" &&
    typeof msg.ny === "number"
  ) {
    return {
      kind: "visualCue",
      message: {
        type: "visualCue",
        cue: {
          kind: msg.kind,
          nx: msg.nx,
          ny: msg.ny,
          ...(typeof msg.nx2 === "number" ? { nx2: msg.nx2 } : {}),
          ...(typeof msg.ny2 === "number" ? { ny2: msg.ny2 } : {}),
        },
      },
    };
  }

  if (msg.type === "error") {
    const clean = typeof msg.message === "string" ? msg.message.trim() : "";
    if (msg.errorCode === "SCREEN_CAPTURE_EMPTY") {
      return {
        kind: "protected_screen",
        message: clean || "SCREEN_CAPTURE_EMPTY",
      };
    }
    if (msg.recoverable !== true && clean) {
      return { kind: "error", message: clean };
    }
  }

  return null;
}
