import {
  BINARY_INPUT,
  VIDEO_FRAME_HEADER,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTouchPacket,
  encodeFramePacket,
  encodeSessionPacket,
  type BinaryTouchAction,
  type DeviceInputEvent,
} from "@anyscreendive/protocol";
import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyOptions3_3_3,
} from "@yume-chan/scrcpy";

const SCRCPY_FLAG_CONFIG = 0x80;
const SCRCPY_FLAG_KEYFRAME = 0x40;
const SCRCPY_PTS_MASK = (1n << 62n) - 1n;
const SCRCPY_NO_PTS = SCRCPY_PTS_MASK;
const HIGH_PROFILES = new Set([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244]);
const TEXT_DECODER = new TextDecoder();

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
    clipboardAutosync: false,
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

/** Zero-copy Annex-B NALU splitter handling 3-byte (`00 00 01`) and 4-byte (`00 00 00 01`) start codes. */
export function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const n = data.byteLength;
  if (n < 4) return [];
  const starts: Array<[number, number]> = [];
  for (let i = 0; i + 3 <= n; ) {
    if (data[i] === 0 && data[i + 1] === 0 && (data[i + 2] === 1 || (i + 4 <= n && data[i + 2] === 0 && data[i + 3] === 1))) {
      const startCodeLen = data[i + 2] === 1 ? 3 : 4;
      starts.push([i, i + startCodeLen]);
      i += startCodeLen;
    } else {
      i += 1;
    }
  }
  if (starts.length === 0) return [data];
  const out: Uint8Array[] = [];
  for (let i = 0; i < starts.length; i++) {
    const bodyStart = starts[i]![1];
    const bodyEnd = i + 1 < starts.length ? starts[i + 1]![0] : n;
    if (bodyEnd > bodyStart) out.push(data.subarray(bodyStart, bodyEnd));
  }
  return out;
}

function parseSingleSpsBody(body: Uint8Array): { width: number; height: number } | null {
  const rbsp: number[] = [];
  for (let i = 0, zeros = 0; i < body.byteLength; i++) {
    const b = body[i]!;
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    rbsp.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  let pos = 0;
  const readBits = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = pos >> 3;
      if (byteIdx >= rbsp.length) throw new RangeError("Unexpected SPS EOF");
      value = (value << 1) | ((rbsp[byteIdx]! >> (7 - (pos++ & 7))) & 1);
    }
    return value;
  };
  const readUe = (): number => {
    let zeros = 0;
    while (readBits(1) === 0) {
      if (++zeros > 32) throw new RangeError("Invalid Exp-Golomb code");
    }
    return zeros > 0 ? (1 << zeros) - 1 + readBits(zeros) : 0;
  };
  const readSe = (): number => {
    const k = readUe();
    return (k & 1) !== 0 ? (k + 1) >> 1 : -((k + 1) >> 1);
  };

  const profileIdc = readBits(8);
  readBits(16);
  readUe();
  let chromaFormatIdc = 1;
  let separateColourPlane = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = readUe();
    if (chromaFormatIdc === 3) separateColourPlane = readBits(1);
    readUe();
    readUe();
    readBits(1);
    if (readBits(1) === 1) {
      const listCount = chromaFormatIdc !== 3 ? 8 : 12;
      for (let j = 0; j < listCount; j++) {
        if (readBits(1) !== 1) continue;
        const size = j < 6 ? 16 : 64;
        for (let i = 0, last = 8, next = 8; i < size; i++) {
          if (next !== 0) next = (last + readSe() + 256) % 256;
          if (next !== 0) last = next;
        }
      }
    }
  }
  readUe();
  const picOrderCntType = readUe();
  if (picOrderCntType === 0) {
    readUe();
  } else if (picOrderCntType === 1) {
    readBits(1);
    readSe();
    readSe();
    for (let i = 0, n = readUe(); i < n; i++) readSe();
  }
  readUe();
  readBits(1);
  const picWidthInMbsMinus1 = readUe();
  const picHeightInMapUnitsMinus1 = readUe();
  const frameMbsOnlyFlag = readBits(1);
  if (frameMbsOnlyFlag === 0) readBits(1);
  readBits(1);
  const [cropLeft, cropRight, cropTop, cropBottom] = readBits(1) === 1 ? [readUe(), readUe(), readUe(), readUe()] : [0, 0, 0, 0];
  const subWidthC = separateColourPlane === 1 ? 1 : chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = (separateColourPlane === 0 && chromaFormatIdc === 1 ? 2 : 1) * (2 - frameMbsOnlyFlag);
  const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * subWidthC;
  const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * subHeightC;
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Parses `(width, height)` from Annex-B H.264 SPS (NALU type 7), including High Profile scaling lists and crop offsets. */
export function parseH264SpsDimensions(annexb: Uint8Array): { width: number; height: number } | null {
  for (const nalu of splitAnnexBNalus(annexb)) {
    if (nalu.byteLength < 2 || (nalu[0]! & 0x1f) !== 7) continue;
    try {
      const dims = parseSingleSpsBody(nalu.subarray(1));
      if (dims) return dims;
    } catch {
      // Ignore malformed candidate NALU and keep scanning.
    }
  }
  return null;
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
    case BINARY_INPUT.TYPE_TEXT:
      return { kind: "event", event: { type: "text", text: TEXT_DECODER.decode(packet.subarray(1)) } };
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
 */
export function computeScrollSegment(nx: number, ny: number, deltaX: number, deltaY: number): ScrollSwipeSegment | null {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;
  if (dx === 0 && dy === 0) return null;
  const nx1 = clamp(Number.isFinite(nx) ? nx : 0.5, 0.05, 0.95);
  const ny1 = clamp(Number.isFinite(ny) ? ny : 0.5, 0.05, 0.95);
  const vertical = Math.abs(dy) >= Math.abs(dx);
  const span = clamp(Math.abs(vertical ? dy : dx) / 800, 0.06, 0.35);
  return vertical
    ? { nx1, ny1, nx2: nx1, ny2: clamp(ny1 + (dy > 0 ? -1 : 1) * span, 0.05, 0.95) }
    : { nx1, ny1, nx2: clamp(nx1 + (dx > 0 ? -1 : 1) * span, 0.05, 0.95), ny2: ny1 };
}

export const ANDROID_KEYCODE_APP_SWITCH = 187;

export type OspSystemKey = "home" | "back" | "enter" | "escape" | "backspace" | "app_switch";
export type OspKeyModifier = "ctrl" | "alt" | "shift" | "meta";

export function mapSystemKeyToAndroid(key: OspSystemKey): number {
  switch (key) {
    case "home":
      return AndroidKeyCode.AndroidHome;
    case "back":
      return AndroidKeyCode.AndroidBack;
    case "enter":
      return AndroidKeyCode.Enter;
    case "escape":
      return AndroidKeyCode.Escape;
    case "backspace":
      return AndroidKeyCode.Backspace;
    case "app_switch":
      return ANDROID_KEYCODE_APP_SWITCH;
  }
}

const SINGLE_CHAR_KEYCODES: Record<string, number> = {
  " ": AndroidKeyCode.Space,
  ",": AndroidKeyCode.Comma,
  ".": AndroidKeyCode.Period,
  "-": AndroidKeyCode.Minus,
  "=": AndroidKeyCode.Equal,
  "[": AndroidKeyCode.BracketLeft,
  "]": AndroidKeyCode.BracketRight,
  "\\": AndroidKeyCode.Backslash,
  ";": AndroidKeyCode.Semicolon,
  "'": AndroidKeyCode.Quote,
  "/": AndroidKeyCode.Slash,
  "`": AndroidKeyCode.Backquote,
  "@": AndroidKeyCode.At,
  "*": AndroidKeyCode.Star,
  "#": AndroidKeyCode.Pound,
  "+": AndroidKeyCode.Plus,
};

const NAMED_W3C_KEYCODES: Record<string, number> = {
  Enter: AndroidKeyCode.Enter,
  Tab: AndroidKeyCode.Tab,
  Backspace: AndroidKeyCode.Backspace,
  Delete: AndroidKeyCode.Delete,
  Escape: AndroidKeyCode.Escape,
  ArrowUp: AndroidKeyCode.ArrowUp,
  ArrowDown: AndroidKeyCode.ArrowDown,
  ArrowLeft: AndroidKeyCode.ArrowLeft,
  ArrowRight: AndroidKeyCode.ArrowRight,
  Home: AndroidKeyCode.Home,
  End: AndroidKeyCode.End,
  PageUp: AndroidKeyCode.PageUp,
  PageDown: AndroidKeyCode.PageDown,
  Insert: AndroidKeyCode.Insert,
  " ": AndroidKeyCode.Space,
  Space: AndroidKeyCode.Space,
  Spacebar: AndroidKeyCode.Space,
  CapsLock: AndroidKeyCode.CapsLock,
  PrintScreen: AndroidKeyCode.PrintScreen,
  Pause: AndroidKeyCode.Pause,
  ContextMenu: AndroidKeyCode.ContextMenu,
  Control: AndroidKeyCode.ControlLeft,
  Shift: AndroidKeyCode.ShiftLeft,
  Alt: AndroidKeyCode.AltLeft,
  Meta: AndroidKeyCode.MetaLeft,
  AudioVolumeUp: AndroidKeyCode.VolumeUp,
  AudioVolumeDown: AndroidKeyCode.VolumeDown,
  F1: AndroidKeyCode.F1,
  F2: AndroidKeyCode.F2,
  F3: AndroidKeyCode.F3,
  F4: AndroidKeyCode.F4,
  F5: AndroidKeyCode.F5,
  F6: AndroidKeyCode.F6,
  F7: AndroidKeyCode.F7,
  F8: AndroidKeyCode.F8,
  F9: AndroidKeyCode.F9,
  F10: AndroidKeyCode.F10,
  F11: AndroidKeyCode.F11,
  F12: AndroidKeyCode.F12,
};

export interface MappedAndroidKey {
  readonly keyCode: number;
  readonly metaState: number;
}

export function mapW3cKeyToAndroid(key: string, modifiers: readonly OspKeyModifier[] = []): MappedAndroidKey | null {
  let metaState = 0;
  for (const mod of modifiers) {
    if (mod === "ctrl") metaState |= AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft;
    else if (mod === "alt") metaState |= AndroidKeyEventMeta.Alt | AndroidKeyEventMeta.AltLeft;
    else if (mod === "shift") metaState |= AndroidKeyEventMeta.Shift | AndroidKeyEventMeta.ShiftLeft;
    else if (mod === "meta") metaState |= AndroidKeyEventMeta.Meta | AndroidKeyEventMeta.MetaLeft;
  }

  const named = NAMED_W3C_KEYCODES[key];
  if (named !== undefined) return { keyCode: named, metaState };

  if (key.length === 1) {
    const code = key.charCodeAt(0);
    if (code >= 97 && code <= 122) return { keyCode: AndroidKeyCode.KeyA + (code - 97), metaState };
    if (code >= 65 && code <= 90) {
      return { keyCode: AndroidKeyCode.KeyA + (code - 65), metaState: metaState | AndroidKeyEventMeta.Shift };
    }
    if (code >= 48 && code <= 57) return { keyCode: AndroidKeyCode.Digit0 + (code - 48), metaState };
    const punct = SINGLE_CHAR_KEYCODES[key];
    if (punct !== undefined) return { keyCode: punct, metaState };
  }
  return null;
}

export function androidKeyEventAction(action: "down" | "up"): (typeof AndroidKeyEventAction)[keyof typeof AndroidKeyEventAction] {
  return action === "down" ? AndroidKeyEventAction.Down : AndroidKeyEventAction.Up;
}

export function isAllDigits(text: string): boolean {
  return /^[0-9]+$/.test(text);
}

export function isPrintableAscii(text: string): boolean {
  return /^[\x20-\x7e]+$/.test(text);
}

export function androidDigitKeycode(ch: string): number | null {
  if (ch.length !== 1 || ch < "0" || ch > "9") return null;
  return AndroidKeyCode.Digit0 + (ch.charCodeAt(0) - 48);
}

/** Reads width and height from a PNG IHDR chunk without decoding pixels. */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}
