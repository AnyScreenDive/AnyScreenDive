import {
  BINARY_INPUT,
  VIDEO_FRAME_HEADER,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTextPacket,
  decodeBinaryTouchPacket,
  encodeFramePacket,
  encodeSessionPacket,
  parseH264SpsDimensions,
  splitAnnexBNalus,
  type BinaryTouchAction,
  type DeviceInputEvent,
} from "@anyscreendive/protocol";
import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyOptions3_3_3,
} from "@yume-chan/scrcpy";
import { imageSize } from "image-size";

const SCRCPY_FLAG_CONFIG = 0x80;
const SCRCPY_FLAG_KEYFRAME = 0x40;
const SCRCPY_PTS_MASK = (1n << 62n) - 1n;
const SCRCPY_NO_PTS = SCRCPY_PTS_MASK;

export interface OspSessionPacket {
  readonly kind: "session";
  readonly width: number;
  readonly height: number;
  readonly isClientResize: boolean;
  readonly rawPacket: Uint8Array;
}

export interface OspMediaPacket<K extends "config" | "keyframe" | "delta" = "config" | "keyframe" | "delta"> {
  readonly kind: K;
  readonly ptsUs: number;
  readonly payload: Uint8Array;
  readonly rawPacket: Uint8Array;
}

export type OspVideoPacket = OspSessionPacket | OspMediaPacket;

export interface ScrcpyPacketHeader {
  readonly isConfig: boolean;
  readonly isKeyframe: boolean;
  readonly rawPts: bigint;
  readonly length: number;
}

export type ScrcpyQualityPreset = "smooth" | "balanced" | "sharp";

export const SCRCPY_QUALITY_OPTIONS: Record<ScrcpyQualityPreset, { maxSize: number; maxFps: number; videoBitRate: number }> = {
  smooth: { maxSize: 1280, maxFps: 60, videoBitRate: 4_000_000 },
  balanced: { maxSize: 1600, maxFps: 30, videoBitRate: 5_000_000 },
  sharp: { maxSize: 1920, maxFps: 30, videoBitRate: 8_000_000 },
};

export function createScrcpyOptions(scid: string, quality: ScrcpyQualityPreset = "sharp"): ScrcpyOptions3_3_3<true> {
  const preset = SCRCPY_QUALITY_OPTIONS[quality];
  return new ScrcpyOptions3_3_3({
    scid,
    tunnelForward: true,
    audio: false,
    // ScrcpyOptions3_3_3 only initializes AckClipboardHandler when clipboardAutosync is true.
    // With it false, ScrcpyControlMessageSerializer.setClipboard() crashes on undefined handler.
    clipboardAutosync: true,
    powerOn: false,
    sendDeviceMeta: false,
    sendCodecMeta: false,
    videoCodec: "h264",
    maxSize: preset.maxSize,
    maxFps: preset.maxFps,
    videoBitRate: preset.videoBitRate,
  });
}

export function buildScrcpyServerArgs(
  serial: string,
  remoteJarPath: string,
  serverVersion: string,
  options: ScrcpyOptions3_3_3<true>,
): string[] {
  return [
    "-s",
    serial,
    "shell",
    `CLASSPATH=${remoteJarPath}`,
    "app_process",
    "/",
    "com.genymobile.scrcpy.Server",
    serverVersion,
    ...options.serialize(),
  ];
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return value < min ? min : value > max ? max : value;
}

export function parseScrcpyPacketHeader(buf: Uint8Array, offset = 0): ScrcpyPacketHeader {
  if (buf.byteLength - offset < VIDEO_FRAME_HEADER.HEADER_SIZE) {
    throw new RangeError("Incomplete 12-byte scrcpy packet header");
  }
  const view = new DataView(buf.buffer, buf.byteOffset + offset, VIDEO_FRAME_HEADER.HEADER_SIZE);
  const length = view.getUint32(8, false);
  if (length < 1 || length > VIDEO_FRAME_HEADER.MAX_PAYLOAD_SIZE) {
    throw new RangeError(`Invalid scrcpy packet length: ${length}`);
  }
  return {
    isConfig: (buf[offset]! & SCRCPY_FLAG_CONFIG) !== 0,
    isKeyframe: (buf[offset]! & SCRCPY_FLAG_KEYFRAME) !== 0,
    rawPts: view.getBigUint64(0, false) & SCRCPY_PTS_MASK,
    length,
  };
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function extractAnnexBConfigPayload(payload: Uint8Array): Uint8Array | null {
  const configNalus = splitAnnexBNalus(payload).filter((nalu) => {
    if (nalu.byteLength === 0) return false;
    const type = nalu[0]! & 0x1f;
    return type === 7 || type === 8;
  });
  if (configNalus.length === 0) return null;
  let total = 0;
  for (const nalu of configNalus) total += 4 + nalu.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const nalu of configNalus) {
    out[offset + 3] = 1;
    out.set(nalu, offset + 4);
    offset += 4 + nalu.byteLength;
  }
  return out;
}

/**
 * Pure incremental normalizer converting scrcpy v3.3.3 12B (`0x80`/`0x40`) H.264 packets
 * into OSP v1 12B/53-bit packets (`0x80` Session, `0x40` Config, `0x20` Keyframe, `0x00` Delta).
 * Re-emits `0x80` + `0x40` whenever SPS dimensions change (dynamic rotation).
 */
export class ScrcpyStreamNormalizer {
  private pending: Uint8Array = new Uint8Array(0);
  private lastPtsUs = 0n;
  private knownWidth = 0;
  private knownHeight = 0;
  private latestConfigPayload: Uint8Array | null = null;
  private readonly startUs: bigint;

  constructor(initialClockUs: bigint = 0n) {
    this.startUs = initialClockUs;
  }

  get width(): number {
    return this.knownWidth;
  }

  get height(): number {
    return this.knownHeight;
  }

  reset(): void {
    this.pending = new Uint8Array(0);
    this.lastPtsUs = 0n;
    this.knownWidth = 0;
    this.knownHeight = 0;
    this.latestConfigPayload = null;
  }

  append(chunk: Uint8Array, fallbackClockUs: bigint = 0n): OspVideoPacket[] {
    if (chunk.byteLength === 0) return [];
    const buf = concatBytes(this.pending, chunk);
    const out: OspVideoPacket[] = [];
    let pos = 0;
    while (buf.byteLength - pos >= VIDEO_FRAME_HEADER.HEADER_SIZE) {
      const header = parseScrcpyPacketHeader(buf, pos);
      const totalLen = VIDEO_FRAME_HEADER.HEADER_SIZE + header.length;
      if (buf.byteLength - pos < totalLen) break;
      const payload = buf.subarray(pos + VIDEO_FRAME_HEADER.HEADER_SIZE, pos + totalLen);
      out.push(...this.normalizePacket(header, payload, fallbackClockUs));
      pos += totalLen;
    }
    this.pending = pos < buf.byteLength ? buf.slice(pos) : new Uint8Array(0);
    return out;
  }

  normalizePacket(header: ScrcpyPacketHeader, payload: Uint8Array, fallbackClockUs: bigint = 0n): OspVideoPacket[] {
    const out: OspVideoPacket[] = [];
    const kind: "config" | "keyframe" | "delta" = header.isConfig
      ? "config"
      : header.isKeyframe
        ? "keyframe"
        : "delta";

    if (kind === "config") this.latestConfigPayload = payload.slice();

    let rotated = false;
    if (kind !== "delta") {
      const dims = parseH264SpsDimensions(payload);
      if (dims && (dims.width !== this.knownWidth || dims.height !== this.knownHeight)) {
        const hadDimensions = this.knownWidth > 0 && this.knownHeight > 0;
        this.knownWidth = dims.width;
        this.knownHeight = dims.height;
        rotated = hadDimensions;
        if (kind === "keyframe") {
          const inlineConfig = extractAnnexBConfigPayload(payload);
          if (inlineConfig) this.latestConfigPayload = inlineConfig;
        }
        out.push({
          kind: "session",
          width: dims.width,
          height: dims.height,
          isClientResize: false,
          rawPacket: encodeSessionPacket(dims.width, dims.height, false),
        });
      }
    }

    const safePts = kind === "config" ? this.lastPtsUs : this.nextSafePts(header.rawPts, fallbackClockUs);

    // On dynamic rotation detected inside a keyframe, re-emit cached `0x40` config after `0x80`.
    if (rotated && kind === "keyframe" && this.latestConfigPayload) {
      const cfgRaw = encodeFramePacket("config", safePts, this.latestConfigPayload);
      out.push({
        kind: "config",
        ptsUs: Number(safePts),
        payload: cfgRaw.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE),
        rawPacket: cfgRaw,
      });
    }

    const rawPacket = encodeFramePacket(kind, safePts, payload);
    out.push({
      kind,
      ptsUs: Number(safePts),
      payload: rawPacket.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE),
      rawPacket,
    });
    return out;
  }

  private nextSafePts(rawPts: bigint, fallbackClockUs: bigint): bigint {
    let candidate =
      rawPts === SCRCPY_NO_PTS || rawPts > VIDEO_FRAME_HEADER.PTS_SAFE_MASK ? fallbackClockUs - this.startUs : rawPts;
    if (candidate < 0n) candidate = 0n;
    if (candidate <= this.lastPtsUs && this.lastPtsUs > 0n) candidate = this.lastPtsUs + 1n;
    this.lastPtsUs = candidate & VIDEO_FRAME_HEADER.PTS_SAFE_MASK;
    return this.lastPtsUs;
  }
}

export interface NormalizedPointerTarget {
  readonly x: number;
  readonly y: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
}

export function normalizePointerCoords(nx: number, ny: number, width: number, height: number): NormalizedPointerTarget {
  const vw = clamp(Math.trunc(width), 1, 0xffff);
  const vh = clamp(Math.trunc(height), 1, 0xffff);
  return {
    x: clamp(Math.round(clamp01(nx) * (vw - 1)), 0, vw - 1),
    y: clamp(Math.round(clamp01(ny) * (vh - 1)), 0, vh - 1),
    videoWidth: vw,
    videoHeight: vh,
  };
}

export type TouchContactState =
  | { readonly phase: "idle"; readonly generation: number }
  | { readonly phase: "down"; readonly x: number; readonly y: number; readonly generation: number };

export type TouchContactEvent =
  | { readonly type: "down" | "move" | "up"; readonly x: number; readonly y: number }
  | { readonly type: "reset" };

export function reduceTouchContact(
  state: TouchContactState,
  event: TouchContactEvent,
): {
  readonly nextState: TouchContactState;
  readonly accept: boolean;
  readonly action?: (typeof AndroidMotionEventAction)[keyof typeof AndroidMotionEventAction];
} {
  if (event.type === "reset") {
    return { nextState: { phase: "idle", generation: state.generation + 1 }, accept: true };
  }
  if (!Number.isFinite(event.x) || !Number.isFinite(event.y)) {
    return { nextState: state, accept: false };
  }
  const cx = clamp01(event.x);
  const cy = clamp01(event.y);
  if (event.type === "down") {
    if (state.phase === "down") return { nextState: state, accept: false };
    return {
      nextState: { phase: "down", x: cx, y: cy, generation: state.generation + 1 },
      accept: true,
      action: AndroidMotionEventAction.Down,
    };
  }
  if (state.phase !== "down") return { nextState: state, accept: false };
  if (event.type === "move") {
    return {
      nextState: { phase: "down", x: cx, y: cy, generation: state.generation },
      accept: true,
      action: AndroidMotionEventAction.Move,
    };
  }
  return {
    nextState: { phase: "idle", generation: state.generation },
    accept: true,
    action: AndroidMotionEventAction.Up,
  };
}

export function mapPointerButton(button?: "left" | "middle" | "right"): number {
  switch (button) {
    case "right":
      return AndroidMotionEventButton.Secondary;
    case "middle":
      return AndroidMotionEventButton.Tertiary;
    default:
      return AndroidMotionEventButton.Primary;
  }
}

export type DecodedBinaryInput =
  | { readonly kind: "event"; readonly event: DeviceInputEvent }
  | { readonly kind: "keycode"; readonly keycode: number };

function touchActionToPointerAction(action: BinaryTouchAction): "down" | "move" | "up" {
  switch (action) {
    case BINARY_INPUT.TOUCH_ACTION_DOWN:
      return "down";
    case BINARY_INPUT.TOUCH_ACTION_MOVE:
      return "move";
    case BINARY_INPUT.TOUCH_ACTION_UP:
      return "up";
  }
}

/** Decodes OSP v1 binary input packets (`0x00` keycode, `0x01` text, `0x02` touch, `0x03` scroll). */
export function decodeBinaryInputPacket(packet: Uint8Array): DecodedBinaryInput | null {
  if (packet.byteLength < 1) return null;
  switch (packet[0]) {
    case BINARY_INPUT.TYPE_TOUCH: {
      const t = decodeBinaryTouchPacket(packet);
      if (!t) return null;
      return {
        kind: "event",
        event: { type: "pointer", action: touchActionToPointerAction(t.action), x: t.nx, y: t.ny },
      };
    }
    case BINARY_INPUT.TYPE_SCROLL: {
      const s = decodeBinaryScrollPacket(packet);
      if (!s) return null;
      return {
        kind: "event",
        event: { type: "scroll", x: s.nx, y: s.ny, deltaX: s.deltaX, deltaY: s.deltaY },
      };
    }
    case BINARY_INPUT.TYPE_KEYCODE: {
      const k = decodeBinaryKeyPacket(packet);
      return k ? { kind: "keycode", keycode: k.keycode } : null;
    }
    case BINARY_INPUT.TYPE_TEXT: {
      const decoded = decodeBinaryTextPacket(packet);
      return decoded ? { kind: "event", event: { type: "text", text: decoded.text } } : null;
    }
    default:
      return null;
  }
}

export interface ScrollSwipeSegment {
  readonly nx1: number;
  readonly ny1: number;
  readonly nx2: number;
  readonly ny2: number;
}

/**
 * Converts OSP v1 scroll deltas into a touch swipe segment.
 * Positive `deltaY` scrolls the page down, so the finger swipes upward (`ny2 < ny1`).
 * Deltas with `|delta| <= 1.0` are treated as normalized viewport fractions (clamped to `[0.15, 0.85]`);
 * larger deltas are treated as CSS pixel/wheel deltas.
 */
export function computeScrollSegment(nx: number, ny: number, deltaX: number, deltaY: number): ScrollSwipeSegment | null {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;
  if (dx === 0 && dy === 0) return null;
  const nx1 = clamp(Number.isFinite(nx) ? nx : 0.5, 0.05, 0.95);
  const ny1 = clamp(Number.isFinite(ny) ? ny : 0.5, 0.05, 0.95);
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const absDelta = Math.abs(vertical ? dy : dx);
  const span = absDelta <= 1 ? clamp(absDelta, 0.15, 0.85) : clamp(absDelta / 800, 0.06, 0.65);
  return vertical
    ? { nx1, ny1, nx2: nx1, ny2: clamp(ny1 + (dy > 0 ? -1 : 1) * span, 0.05, 0.95) }
    : { nx1, ny1, nx2: clamp(nx1 + (dx > 0 ? -1 : 1) * span, 0.05, 0.95), ny2: ny1 };
}

export {
  ANDROID_KEYCODE_APP_SWITCH,
  mapSystemKeyToAndroid,
  mapSystemKeyWithMetaToAndroid,
  mapW3cKeyToAndroid,
  type MappedAndroidKey,
  type OspKeyModifier,
  type OspSystemKey,
} from "./keys.ts";

export function androidKeyEventAction(action: "down" | "up"): (typeof AndroidKeyEventAction)[keyof typeof AndroidKeyEventAction] {
  return action === "down" ? AndroidKeyEventAction.Down : AndroidKeyEventAction.Up;
}

export function isAllDigits(text: string): boolean {
  return /^[0-9]+$/.test(text);
}

export function isPrintableAscii(text: string): boolean {
  return /^[\x20-\x7e]+$/.test(text);
}

export type AsciiTextSegment =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "key"; readonly key: "enter" | "tab"; readonly keyCode: number };

/**
 * Segments pure printable ASCII text containing optional `\n`, `\r\n`, and `\t` into
 * ordered `injectText` chunks and Enter/Tab key presses, avoiding clipboard overwrites.
 * Returns `null` when the string contains non-ASCII or other control characters.
 */
export function segmentAsciiTextInput(text: string): AsciiTextSegment[] | null {
  if (!text.length) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  if (!/^[\x20-\x7e\n\t]+$/.test(normalized)) return null;
  const segments: AsciiTextSegment[] = [];
  let chunkStart = 0;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch !== "\n" && ch !== "\t") continue;
    if (i > chunkStart) segments.push({ kind: "text", value: normalized.slice(chunkStart, i) });
    segments.push(
      ch === "\n"
        ? { kind: "key", key: "enter", keyCode: AndroidKeyCode.Enter }
        : { kind: "key", key: "tab", keyCode: AndroidKeyCode.Tab },
    );
    chunkStart = i + 1;
  }
  if (chunkStart < normalized.length) {
    segments.push({ kind: "text", value: normalized.slice(chunkStart) });
  }
  return segments;
}

export function androidDigitKeycode(ch: string): number | null {
  if (ch.length !== 1 || ch < "0" || ch > "9") return null;
  return AndroidKeyCode.Digit0 + (ch.charCodeAt(0) - 48);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function isPngBuffer(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/** Reads width and height from an image buffer (PNG/JPEG/WebP) via `image-size` without decoding pixels. */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  try {
    const result = imageSize(bytes);
    return result.width > 0 && result.height > 0 ? { width: result.width, height: result.height } : null;
  } catch {
    return null;
  }
}

export const SCRCPY_CLIPBOARD_MAX_BYTES = 64 * 1024;
export const SCRCPY_DEVICE_MSG_MAX_BUFFER_BYTES = 256 * 1024;
export const SCRCPY_DEVICE_MSG_TYPE = {
  CLIPBOARD: 0,
  ACK_CLIPBOARD: 1,
  UHID_OUTPUT: 2,
} as const;

export type ScrcpyDeviceMessage =
  | { readonly type: "clipboard"; readonly text: string; readonly byteLength: number; readonly truncated: boolean }
  | { readonly type: "ack_clipboard"; readonly sequence: bigint }
  | { readonly type: "uhid_output"; readonly id: number; readonly size: number };

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

function sliceUtf8Boundary(bytes: Uint8Array, maxBytes: number): {
  readonly slice: Uint8Array;
  readonly truncated: boolean;
} {
  if (bytes.byteLength <= maxBytes) return { slice: bytes, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { slice: bytes.subarray(0, end), truncated: true };
}

export function capUtf8Text(text: string, maxBytes: number = SCRCPY_CLIPBOARD_MAX_BYTES): {
  readonly text: string;
  readonly byteLength: number;
  readonly truncated: boolean;
} {
  const { slice, truncated } = sliceUtf8Boundary(utf8Encoder.encode(text), maxBytes);
  return { text: truncated ? utf8Decoder.decode(slice) : text, byteLength: slice.byteLength, truncated };
}

function decodeUtf8Capped(bytes: Uint8Array, maxBytes: number): { text: string; byteLength: number; truncated: boolean } {
  const { slice, truncated } = sliceUtf8Boundary(bytes, maxBytes);
  return { text: utf8Decoder.decode(slice), byteLength: slice.byteLength, truncated };
}

/**
 * Pure incremental parser for scrcpy v3.3.3 device-to-host control messages:
 * `0` (`TYPE_CLIPBOARD`), `1` (`TYPE_ACK_CLIPBOARD`), and `2` (`TYPE_UHID_OUTPUT`).
 */
export class ScrcpyDeviceMessageParser {
  private pending: Uint8Array = new Uint8Array(0);
  private readonly maxBufferBytes: number;
  private readonly maxClipboardBytes: number;

  constructor(opts: { readonly maxBufferBytes?: number; readonly maxClipboardBytes?: number } = {}) {
    this.maxBufferBytes = opts.maxBufferBytes ?? SCRCPY_DEVICE_MSG_MAX_BUFFER_BYTES;
    this.maxClipboardBytes = opts.maxClipboardBytes ?? SCRCPY_CLIPBOARD_MAX_BYTES;
  }

  reset(): void {
    this.pending = new Uint8Array(0);
  }

  append(chunk: Uint8Array): ScrcpyDeviceMessage[] {
    if (chunk.byteLength === 0) return [];
    if (this.pending.byteLength + chunk.byteLength > this.maxBufferBytes) {
      this.pending = new Uint8Array(0);
      throw new RangeError(`scrcpy device message buffer exceeded ${this.maxBufferBytes} bytes`);
    }
    const buf = concatBytes(this.pending, chunk);
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out: ScrcpyDeviceMessage[] = [];
    let pos = 0;

    while (pos < buf.byteLength) {
      const msgType = buf[pos]!;
      if (msgType === SCRCPY_DEVICE_MSG_TYPE.CLIPBOARD) {
        if (buf.byteLength - pos < 5) break;
        const len = view.getUint32(pos + 1, false);
        if (len > this.maxBufferBytes - 5) {
          this.pending = new Uint8Array(0);
          throw new RangeError(`scrcpy clipboard message length ${len} exceeds buffer limit`);
        }
        if (buf.byteLength - pos < 5 + len) break;
        const decoded = decodeUtf8Capped(buf.subarray(pos + 5, pos + 5 + len), this.maxClipboardBytes);
        out.push({ type: "clipboard", ...decoded });
        pos += 5 + len;
      } else if (msgType === SCRCPY_DEVICE_MSG_TYPE.ACK_CLIPBOARD) {
        if (buf.byteLength - pos < 9) break;
        out.push({ type: "ack_clipboard", sequence: view.getBigUint64(pos + 1, false) });
        pos += 9;
      } else if (msgType === SCRCPY_DEVICE_MSG_TYPE.UHID_OUTPUT) {
        if (buf.byteLength - pos < 5) break;
        const id = view.getUint16(pos + 1, false);
        const size = view.getUint16(pos + 3, false);
        if (buf.byteLength - pos < 5 + size) break;
        out.push({ type: "uhid_output", id, size });
        pos += 5 + size;
      } else {
        this.pending = new Uint8Array(0);
        throw new RangeError(`Unknown scrcpy device message type: ${msgType}`);
      }
    }

    this.pending = pos < buf.byteLength ? buf.slice(pos) : new Uint8Array(0);
    return out;
  }
}
