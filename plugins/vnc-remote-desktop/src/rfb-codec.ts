import { createCipheriv } from "node:crypto";
import { constants as zlibConstants, createInflate, type Inflate } from "node:zlib";

export const RFB_ENCODINGS = {
  RAW: 0,
  COPY_RECT: 1,
  TIGHT: 7,
  DESKTOP_SIZE: -223,
  EXTENDED_DESKTOP_SIZE: -308,
  COMPRESS_LEVEL_6: -250,
  JPEG_QUALITY_8: -24,
} as const;

export const RFB_CLIENT_MSG = {
  SET_PIXEL_FORMAT: 0,
  SET_ENCODINGS: 2,
  FRAMEBUFFER_UPDATE_REQUEST: 3,
  KEY_EVENT: 4,
  POINTER_EVENT: 5,
  CLIENT_CUT_TEXT: 6,
  SET_DESKTOP_SIZE: 251,
} as const;

export const DESKTOP_SIZE_BOUNDS = {
  MIN_WIDTH: 320,
  MAX_WIDTH: 3840,
  MIN_HEIGHT: 240,
  MAX_HEIGHT: 2160,
} as const;

export interface RfbScreenInfo {
  id: number;
  x: number;
  y: number;
  w: number;
  h: number;
  flags: number;
}

export interface ExtendedDesktopSizeRect {
  reason: number;
  status: number;
  width: number;
  height: number;
  screens: RfbScreenInfo[];
}

export function clampDesktopSize(width: number, height: number): { width: number; height: number } {
  const safeW = Number.isFinite(width) ? Math.round(width) : 1920;
  const safeH = Number.isFinite(height) ? Math.round(height) : 1080;
  return {
    width: Math.max(DESKTOP_SIZE_BOUNDS.MIN_WIDTH, Math.min(DESKTOP_SIZE_BOUNDS.MAX_WIDTH, safeW)),
    height: Math.max(DESKTOP_SIZE_BOUNDS.MIN_HEIGHT, Math.min(DESKTOP_SIZE_BOUNDS.MAX_HEIGHT, safeH)),
  };
}

export function parseExtendedDesktopSizeBody(
  reason: number,
  status: number,
  width: number,
  height: number,
  body: Uint8Array,
): ExtendedDesktopSizeRect {
  if (body.byteLength < 4) {
    throw new Error(`ExtendedDesktopSize body too short: ${body.byteLength}`);
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const numScreens = view.getUint8(0);
  const expectedLen = 4 + numScreens * 16;
  if (body.byteLength < expectedLen) {
    throw new Error(`ExtendedDesktopSize screen list truncated: got ${body.byteLength}, need ${expectedLen}`);
  }
  const screens: RfbScreenInfo[] = [];
  for (let i = 0; i < numScreens; i++) {
    const off = 4 + i * 16;
    screens.push({
      id: view.getUint32(off, false),
      x: view.getUint16(off + 4, false),
      y: view.getUint16(off + 6, false),
      w: view.getUint16(off + 8, false),
      h: view.getUint16(off + 10, false),
      flags: view.getUint32(off + 12, false),
    });
  }
  return { reason, status, width, height, screens };
}

export interface DesktopResizeLayout {
  fbWidth: number;
  fbHeight: number;
  screens: RfbScreenInfo[];
}

/**
 * Computes a valid non-overlapping RFB multi-screen layout when resizing the primary screen.
 * Screens positioned strictly to the right or below the old primary screen shift by the size
 * delta so they never overlap or leave dead gaps, and fbWidth/fbHeight tightly enclose all screens.
 */
export function layoutResizedScreens(
  width: number,
  height: number,
  screens: readonly RfbScreenInfo[] = [],
): DesktopResizeLayout {
  const clamped = clampDesktopSize(width, height);
  if (screens.length === 0) {
    return {
      fbWidth: clamped.width,
      fbHeight: clamped.height,
      screens: [{ id: 0, x: 0, y: 0, w: clamped.width, h: clamped.height, flags: 0 }],
    };
  }

  const primary = screens[0]!;
  const oldRight = primary.x + primary.w;
  const oldBottom = primary.y + primary.h;
  const deltaW = clamped.width - primary.w;
  const deltaH = clamped.height - primary.h;

  const updated: RfbScreenInfo[] = [];
  let fbWidth = primary.x + clamped.width;
  let fbHeight = primary.y + clamped.height;

  for (let i = 0; i < Math.min(255, screens.length); i++) {
    const s = screens[i]!;
    if (i === 0) {
      updated.push({ ...s, w: clamped.width, h: clamped.height });
      continue;
    }
    const nextX = s.x >= oldRight ? Math.max(0, s.x + deltaW) : s.x;
    const nextY = s.y >= oldBottom ? Math.max(0, s.y + deltaH) : s.y;
    const clampedX = Math.min(0xffff, nextX);
    const clampedY = Math.min(0xffff, nextY);
    updated.push({ ...s, x: clampedX, y: clampedY });
    fbWidth = Math.max(fbWidth, clampedX + s.w);
    fbHeight = Math.max(fbHeight, clampedY + s.h);
  }

  return {
    fbWidth: Math.min(MAX_RECT_DIM, fbWidth),
    fbHeight: Math.min(MAX_RECT_DIM, fbHeight),
    screens: updated,
  };
}

export function encodeSetDesktopSizeMessage(
  width: number,
  height: number,
  screens: readonly RfbScreenInfo[] = [],
): Buffer {
  const layout = layoutResizedScreens(width, height, screens);
  const count = layout.screens.length;
  const buf = Buffer.alloc(8 + count * 16);
  buf[0] = RFB_CLIENT_MSG.SET_DESKTOP_SIZE;
  buf[1] = 0; // padding
  buf.writeUInt16BE(layout.fbWidth, 2);
  buf.writeUInt16BE(layout.fbHeight, 4);
  buf[6] = count;
  buf[7] = 0; // padding
  for (let i = 0; i < count; i++) {
    const s = layout.screens[i]!;
    const off = 8 + i * 16;
    buf.writeUInt32BE(s.id >>> 0, off);
    buf.writeUInt16BE(s.x & 0xffff, off + 4);
    buf.writeUInt16BE(s.y & 0xffff, off + 6);
    buf.writeUInt16BE(s.w & 0xffff, off + 8);
    buf.writeUInt16BE(s.h & 0xffff, off + 10);
    buf.writeUInt32BE(s.flags >>> 0, off + 12);
  }
  return buf;
}

export const RFB_SECURITY = {
  INVALID: 0,
  NONE: 1,
  VNC_AUTH: 2,
} as const;

export const MAX_RECT_DIM = 16384;
export const MAX_RECT_PAYLOAD = 32 * 1024 * 1024;
export const MAX_RFB_TEXT_LEN = 64 * 1024;
export const MAX_RFB_CUT_TEXT_LEN = 4 * 1024 * 1024;
export const MAX_BYTE_QUEUE_BYTES = 64 * 1024 * 1024;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

export function assertRfbLength(label: string, length: number, maxLength: number): number {
  if (!Number.isInteger(length) || length < 0 || length > maxLength) {
    throw new Error(`${label} length ${length} exceeds limit (${maxLength} bytes)`);
  }
  return length;
}

export type RfbRect =
  | { kind: "jpeg"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "png"; x: number; y: number; w: number; h: number; data: Uint8Array }
  | { kind: "copy-rect"; x: number; y: number; w: number; h: number; srcX: number; srcY: number }
  | { kind: "fill"; x: number; y: number; w: number; h: number; r: number; g: number; b: number }
  | { kind: "raw-rgba"; x: number; y: number; w: number; h: number; data: Uint8Array };

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.startsWith("127.")
  );
}

export function reverseBits(byte: number): number {
  let v = byte & 0xff;
  v = ((v & 0xf0) >> 4) | ((v & 0x0f) << 4);
  v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
  v = ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
  return v;
}

/**
 * RFB 3.8 §7.2.2 VNC Authentication.
 * Uses OpenSSL 3 `des-ede3-ecb` with `K||K||K` because single `des-ecb` is omitted
 * in Node 24's default provider while 3-key EDE with identical keys is identical to DES-ECB.
 */
export function vncAuthResponse(password: string, challenge: Uint8Array): Buffer {
  if (challenge.byteLength !== 16) {
    throw new Error(`Invalid VNC auth challenge length: ${challenge.byteLength}`);
  }
  const rawPass = Buffer.from(password, "latin1");
  const key8 = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    key8[i] = reverseBits(i < rawPass.length ? rawPass[i]! : 0);
  }
  const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key8, key8, key8]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

export function encodePixelFormatMessage(): Buffer {
  const buf = Buffer.alloc(20);
  buf[0] = 0; // SetPixelFormat
  buf[4] = 32; // bitsPerPixel
  buf[5] = 24; // depth
  buf[6] = 0; // bigEndian = false
  buf[7] = 1; // trueColor = true
  buf.writeUInt16BE(255, 8);
  buf.writeUInt16BE(255, 10);
  buf.writeUInt16BE(255, 12);
  buf[14] = 0; // redShift -> byte 0 (R)
  buf[15] = 8; // greenShift -> byte 1 (G)
  buf[16] = 16; // blueShift -> byte 2 (B)
  return buf;
}

export function encodeSetEncodingsMessage(encodings: readonly number[]): Buffer {
  const buf = Buffer.alloc(4 + encodings.length * 4);
  buf[0] = 2; // SetEncodings
  buf.writeUInt16BE(encodings.length, 2);
  for (let i = 0; i < encodings.length; i++) {
    buf.writeInt32BE(encodings[i]!, 4 + i * 4);
  }
  return buf;
}

export function encodeFramebufferUpdateRequest(
  x: number,
  y: number,
  w: number,
  h: number,
  incremental: boolean,
): Buffer {
  const buf = Buffer.alloc(10);
  buf[0] = 3; // FramebufferUpdateRequest
  buf[1] = incremental ? 1 : 0;
  buf.writeUInt16BE(x, 2);
  buf.writeUInt16BE(y, 4);
  buf.writeUInt16BE(w, 6);
  buf.writeUInt16BE(h, 8);
  return buf;
}

export function encodePointerEvent(buttonMask: number, x: number, y: number): Buffer {
  const buf = Buffer.alloc(6);
  buf[0] = 5; // PointerEvent
  buf[1] = buttonMask & 0xff;
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(x))), 2);
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.round(y))), 4);
  return buf;
}

export function encodeKeyEvent(down: boolean, keysym: number): Buffer {
  const buf = Buffer.alloc(8);
  buf[0] = 4; // KeyEvent
  buf[1] = down ? 1 : 0;
  buf.writeUInt32BE(keysym >>> 0, 4);
  return buf;
}

export function encodeRfbLatin1(text: string): { buffer: Buffer; hasNonLatin1: boolean } {
  const bytes: number[] = [];
  let hasNonLatin1 = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0xff) {
      bytes.push(cp);
    } else {
      bytes.push(0x3f); // '?' replacement for codepoints outside ISO 8859-1
      hasNonLatin1 = true;
    }
  }
  return { buffer: Buffer.from(bytes), hasNonLatin1 };
}

export function encodeClientCutTextBytes(payload: Uint8Array): Buffer {
  const buf = Buffer.alloc(8 + payload.byteLength);
  buf[0] = RFB_CLIENT_MSG.CLIENT_CUT_TEXT;
  buf.writeUInt32BE(payload.byteLength, 4);
  buf.set(payload, 8);
  return buf;
}

export function encodeClientCutText(text: string): Buffer {
  return encodeClientCutTextBytes(encodeRfbLatin1(text).buffer);
}

export function readCompactLength(
  buf: Uint8Array,
  offset: number,
): { length: number; bytesRead: number } | null {
  if (offset >= buf.byteLength) return null;
  const b0 = buf[offset]!;
  let len = b0 & 0x7f;
  if ((b0 & 0x80) === 0) return { length: len, bytesRead: 1 };
  if (offset + 1 >= buf.byteLength) return null;
  const b1 = buf[offset + 1]!;
  len |= (b1 & 0x7f) << 7;
  if ((b1 & 0x80) === 0) return { length: len, bytesRead: 2 };
  if (offset + 2 >= buf.byteLength) return null;
  return { length: len | (buf[offset + 2]! << 14), bytesRead: 3 };
}

export function coversFullFrame(
  rects: readonly { x: number; y: number; w: number; h: number }[],
  width: number,
  height: number,
): boolean {
  if (width <= 0 || height <= 0 || rects.length === 0) return false;
  for (const r of rects) {
    if (r.x <= 0 && r.y <= 0 && r.x + r.w >= width && r.y + r.h >= height) return true;
  }
  const ySet = new Set<number>([0, height]);
  for (const r of rects) {
    if (r.w <= 0 || r.h <= 0) continue;
    const y0 = Math.max(0, Math.min(height, r.y));
    const y1 = Math.max(0, Math.min(height, r.y + r.h));
    if (y0 < y1) {
      ySet.add(y0);
      ySet.add(y1);
    }
  }
  const ys = Array.from(ySet).sort((a, b) => a - b);
  for (let i = 0; i < ys.length - 1; i++) {
    const bandTop = ys[i]!;
    const bandBottom = ys[i + 1]!;
    const intervals: Array<[number, number]> = [];
    for (const r of rects) {
      if (r.y <= bandTop && r.y + r.h >= bandBottom && r.w > 0) {
        const x0 = Math.max(0, Math.min(width, r.x));
        const x1 = Math.max(0, Math.min(width, r.x + r.w));
        if (x0 < x1) intervals.push([x0, x1]);
      }
    }
    if (intervals.length === 0) return false;
    intervals.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    for (const [x0, x1] of intervals) {
      if (x0 > covered) return false;
      if (x1 > covered) covered = x1;
      if (covered >= width) break;
    }
    if (covered < width) return false;
  }
  return true;
}

export class PersistentZlibStreams {
  private readonly streams: Array<Inflate | null> = [null, null, null, null];

  private ensure(id: number, reset: boolean): Inflate {
    if (reset || this.streams[id] === null) {
      this.streams[id]?.close();
      const s = createInflate({ flush: zlibConstants.Z_SYNC_FLUSH });
      this.streams[id] = s;
      return s;
    }
    return this.streams[id]!;
  }

  inflate(id: number, reset: boolean, compressed: Uint8Array, expectedLen: number): Promise<Buffer> {
    const stream = this.ensure(id, reset);
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const cleanup = () => {
        stream.off("data", onData);
        stream.off("error", onError);
      };
      const onData = (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        stream.close();
        this.streams[id] = null;
        reject(err);
      };
      stream.on("data", onData);
      stream.on("error", onError);
      stream.write(compressed, (writeErr) => {
        if (writeErr) {
          onError(writeErr);
          return;
        }
        stream.flush(zlibConstants.Z_SYNC_FLUSH, () => {
          if (settled) return;
          settled = true;
          cleanup();
          const out = Buffer.concat(chunks, total);
          if (out.length < expectedLen) {
            reject(new Error(`Tight zlib underflow: got ${out.length}, expected ${expectedLen}`));
            return;
          }
          resolve(out.subarray(0, expectedLen));
        });
      });
    });
  }

  dispose(): void {
    for (let i = 0; i < 4; i++) {
      this.streams[i]?.close();
      this.streams[i] = null;
    }
  }
}

export class ByteQueue {
  private chunks: Buffer[] = [];
  private headOffset = 0;
  private totalBytes = 0;
  private waiters: Array<() => void> = [];
  private readonly maxBytes: number;

  constructor(maxBytes = MAX_BYTE_QUEUE_BYTES) {
    this.maxBytes = maxBytes;
  }

  get available(): number {
    return this.totalBytes;
  }

  append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.totalBytes + chunk.byteLength > this.maxBytes) {
      throw new Error(
        `RFB receive queue exceeded ceiling (${this.totalBytes + chunk.byteLength} > ${this.maxBytes} bytes)`,
      );
    }
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.chunks.push(buf);
    this.totalBytes += buf.byteLength;
    const pending = this.waiters;
    this.waiters = [];
    for (const wake of pending) wake();
  }

  private waitForData(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error("RFB stream closed"));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(onData);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(signal.reason ?? new Error("RFB stream closed"));
      };
      const onData = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      this.waiters.push(onData);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async readExact(n: number, signal: AbortSignal): Promise<Buffer> {
    assertRfbLength("RFB readExact", n, this.maxBytes);
    while (this.totalBytes < n) {
      await this.waitForData(signal);
    }
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0]!;
    if (first.length - this.headOffset >= n) {
      const slice = first.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.totalBytes -= n;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      // Return a zero-copy view over the queued chunk; copy only if a tiny slice would pin a huge buffer.
      return first.length > 64 * 1024 && n * 4 < first.length ? Buffer.from(slice) : slice;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const head = this.chunks[0]!;
      const avail = head.length - this.headOffset;
      const take = Math.min(avail, n - written);
      head.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset === head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  async readCompactLength(signal: AbortSignal): Promise<number> {
    const b0 = (await this.readExact(1, signal))[0]!;
    let len = b0 & 0x7f;
    if ((b0 & 0x80) === 0) return len;
    const b1 = (await this.readExact(1, signal))[0]!;
    len |= (b1 & 0x7f) << 7;
    if ((b1 & 0x80) === 0) return len;
    const b2 = (await this.readExact(1, signal))[0]!;
    return len | (b2 << 14);
  }
}

export function rgb24ToRgba(rgb: Uint8Array, pixelCount: number): Buffer {
  const rgba = Buffer.allocUnsafe(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const s = i * 3;
    const d = i * 4;
    rgba[d] = rgb[s]!;
    rgba[d + 1] = rgb[s + 1]!;
    rgba[d + 2] = rgb[s + 2]!;
    rgba[d + 3] = 255;
  }
  return rgba;
}

export function applyTightGradient(residuals: Uint8Array, width: number, height: number): Buffer {
  const pixelCount = width * height;
  const rgba = Buffer.allocUnsafe(pixelCount * 4);
  const out32 = new Uint32Array(rgba.buffer, rgba.byteOffset, pixelCount);
  const rowStride = width * 4;
  let s = 0;
  let d = 0;
  let idx = 0;

  for (let y = 0; y < height; y++) {
    const hasAbove = y > 0;
    for (let x = 0; x < width; x++) {
      const hasLeft = x > 0;
      let pr = 0;
      let pg = 0;
      let pb = 0;
      if (hasLeft && hasAbove) {
        const l = d - 4;
        const a = d - rowStride;
        const al = a - 4;
        pr = rgba[l]! + rgba[a]! - rgba[al]!;
        pg = rgba[l + 1]! + rgba[a + 1]! - rgba[al + 1]!;
        pb = rgba[l + 2]! + rgba[a + 2]! - rgba[al + 2]!;
        if (pr < 0) pr = 0;
        else if (pr > 255) pr = 255;
        if (pg < 0) pg = 0;
        else if (pg > 255) pg = 255;
        if (pb < 0) pb = 0;
        else if (pb > 255) pb = 255;
      } else if (hasLeft) {
        const l = d - 4;
        pr = rgba[l]!;
        pg = rgba[l + 1]!;
        pb = rgba[l + 2]!;
      } else if (hasAbove) {
        const a = d - rowStride;
        pr = rgba[a]!;
        pg = rgba[a + 1]!;
        pb = rgba[a + 2]!;
      }
      const r = (pr + residuals[s]!) & 0xff;
      const g = (pg + residuals[s + 1]!) & 0xff;
      const b = (pb + residuals[s + 2]!) & 0xff;
      out32[idx++] = IS_LITTLE_ENDIAN
        ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
        : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
      s += 3;
      d += 4;
    }
  }
  return rgba;
}

export async function decodeTightRect(
  queue: ByteQueue,
  zlib: PersistentZlibStreams,
  x: number,
  y: number,
  w: number,
  h: number,
  signal: AbortSignal,
): Promise<RfbRect> {
  const ctrl = (await queue.readExact(1, signal))[0]!;
  if ((ctrl & 0x80) !== 0) {
    const type = ctrl & 0xf0;
    if (type === 0x80) {
      const rgb = await queue.readExact(3, signal);
      return { kind: "fill", x, y, w, h, r: rgb[0]!, g: rgb[1]!, b: rgb[2]! };
    }
    if (type === 0x90) {
      const len = await queue.readCompactLength(signal);
      if (len > MAX_RECT_PAYLOAD) throw new Error(`Tight JPEG exceeds limit: ${len}`);
      return { kind: "jpeg", x, y, w, h, data: await queue.readExact(len, signal) };
    }
    if (type === 0xa0) {
      const len = await queue.readCompactLength(signal);
      if (len > MAX_RECT_PAYLOAD) throw new Error(`Tight PNG exceeds limit: ${len}`);
      return { kind: "png", x, y, w, h, data: await queue.readExact(len, signal) };
    }
    throw new Error(`Unsupported Tight compression control: 0x${ctrl.toString(16)}`);
  }

  const streamId = (ctrl >> 4) & 0x03;
  const reset = (ctrl & (1 << streamId)) !== 0;
  const filterId = (ctrl & 0x40) !== 0 ? (await queue.readExact(1, signal))[0]! : 0;

  const readPixels = async (uncompressedLen: number): Promise<Buffer> => {
    if (uncompressedLen > MAX_RECT_PAYLOAD) {
      throw new Error(`Tight uncompressed rect exceeds limit: ${uncompressedLen}`);
    }
    if (uncompressedLen < 12) return queue.readExact(uncompressedLen, signal);
    const compLen = await queue.readCompactLength(signal);
    if (compLen > MAX_RECT_PAYLOAD) {
      throw new Error(`Tight compressed length exceeds limit: ${compLen}`);
    }
    return zlib.inflate(streamId, reset, await queue.readExact(compLen, signal), uncompressedLen);
  };

  if (filterId === 0) {
    return { kind: "raw-rgba", x, y, w, h, data: rgb24ToRgba(await readPixels(w * h * 3), w * h) };
  }
  if (filterId === 1) {
    const numColors = (await queue.readExact(1, signal))[0]! + 1;
    const palette = await queue.readExact(numColors * 3, signal);
    if (numColors === 1) {
      return { kind: "fill", x, y, w, h, r: palette[0]!, g: palette[1]!, b: palette[2]! };
    }
    const rgba = Buffer.allocUnsafe(w * h * 4);
    if (numColors === 2) {
      const rowBytes = Math.ceil(w / 8);
      const bits = await readPixels(rowBytes * h);
      for (let py = 0; py < h; py++) {
        for (let px = 0; px < w; px++) {
          const idx = (bits[py * rowBytes + (px >> 3)]! >> (7 - (px & 7))) & 1;
          const d = (py * w + px) * 4;
          const p = idx * 3;
          rgba[d] = palette[p]!;
          rgba[d + 1] = palette[p + 1]!;
          rgba[d + 2] = palette[p + 2]!;
          rgba[d + 3] = 255;
        }
      }
    } else {
      const indices = await readPixels(w * h);
      for (let i = 0; i < w * h; i++) {
        const idx = indices[i]!;
        if (idx >= numColors) throw new Error(`Tight palette index out of bounds: ${idx}`);
        const p = idx * 3;
        const d = i * 4;
        rgba[d] = palette[p]!;
        rgba[d + 1] = palette[p + 1]!;
        rgba[d + 2] = palette[p + 2]!;
        rgba[d + 3] = 255;
      }
    }
    return { kind: "raw-rgba", x, y, w, h, data: rgba };
  }
  if (filterId === 2) {
    return { kind: "raw-rgba", x, y, w, h, data: applyTightGradient(await readPixels(w * h * 3), w, h) };
  }
  throw new Error(`Unsupported Tight filter ID: ${filterId}`);
}
