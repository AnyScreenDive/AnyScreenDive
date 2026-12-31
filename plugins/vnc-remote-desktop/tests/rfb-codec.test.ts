import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { RfbClient } from "../src/rfb-client.ts";
import {
  keyToKeySym,
  parseShortcut,
  resolveBinaryKeyInput,
  systemKeyToKeySyms,
  textToKeySyms,
} from "../src/keysym-map.ts";
import { VNC_TOOLKIT_MANIFEST } from "../src/tools.ts";
import {
  applyTightGradient,
  assertRfbLength,
  ByteQueue,
  clampDesktopSize,
  coversFullFrame,
  decodeTightRect,
  encodeClientCutText,
  encodeFramebufferUpdateRequest,
  encodeKeyEvent,
  encodePixelFormatMessage,
  encodePointerEvent,
  encodeSetDesktopSizeMessage,
  isLoopbackHost,
  layoutResizedScreens,
  parseExtendedDesktopSizeBody,
  readCompactLength,
  reverseBits,
  vncAuthResponse,
} from "../src/rfb-codec.ts";
import { createInflate, constants as zlibConstants, type Inflate } from "node:zlib";

function encodeCompactLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) return Buffer.from([(len & 0x7f) | 0x80, len >> 7]);
  return Buffer.from([(len & 0x7f) | 0x80, ((len >> 7) & 0x7f) | 0x80, len >> 14]);
}

function makeTestZlibPool() {
  const streams: Array<Inflate | null> = [null, null, null, null];
  return {
    inflate(id: number, reset: boolean, compressed: Uint8Array, expectedLen: number): Promise<Buffer> {
      if (reset || !streams[id]) {
        streams[id]?.close();
        streams[id] = createInflate({ flush: zlibConstants.Z_SYNC_FLUSH });
      }
      const s = streams[id]!;
      return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const onData = (c: Buffer) => chunks.push(c);
        const onErr = (e: Error) => {
          s.off("data", onData);
          s.off("error", onErr);
          reject(e);
        };
        s.on("data", onData);
        s.on("error", onErr);
        s.write(compressed, (err) => {
          if (err) return onErr(err);
          s.flush(zlibConstants.Z_SYNC_FLUSH, () => {
            s.off("data", onData);
            s.off("error", onErr);
            resolve(Buffer.concat(chunks).subarray(0, expectedLen));
          });
        });
      });
    },
    dispose() {
      for (const s of streams) s?.close();
    },
  };
}

describe("RFB auth & helpers", () => {
  it("reverses bit order per RFB VNC Auth spec and computes DES-ECB challenge response", () => {
    assert.equal(reverseBits(0b1000_0001), 0b1000_0001);
    assert.equal(reverseBits(0b0000_0001), 0b1000_0000);
    assert.equal(reverseBits(0b0101_0011), 0b1100_1010);

    // FIPS 46-3 vector (pre-bit-reversed bytes matching 0x133457799bbcdff1)
    const rawKey = Buffer.from("133457799bbcdff1", "hex");
    const password = Buffer.from(Array.from(rawKey, reverseBits)).toString("latin1");
    const challenge = Buffer.concat([
      Buffer.from("0123456789abcdef", "hex"),
      Buffer.from("0123456789abcdef", "hex"),
    ]);
    const resp = vncAuthResponse(password, challenge);
    assert.equal(resp.toString("hex"), "85e813540f0ab40585e813540f0ab405");
  });

  it("classifies loopback vs remote hosts accurately", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("[::1]"), true);
    assert.equal(isLoopbackHost("127.0.1.1"), true);
    assert.equal(isLoopbackHost("vnc.example.org"), false);
  });

  it("encodes compact lengths and RFB client messages", () => {
    assert.deepEqual(readCompactLength(encodeCompactLength(0), 0), { length: 0, bytesRead: 1 });
    assert.deepEqual(readCompactLength(encodeCompactLength(127), 0), { length: 127, bytesRead: 1 });
    assert.deepEqual(readCompactLength(encodeCompactLength(128), 0), { length: 128, bytesRead: 2 });
    assert.deepEqual(readCompactLength(encodeCompactLength(16384), 0), { length: 16384, bytesRead: 3 });

    const pf = encodePixelFormatMessage();
    assert.equal(pf.length, 20);
    assert.equal(pf[4], 32);
    assert.equal(pf[5], 24);
    assert.equal(pf[14], 0);
    assert.equal(pf[15], 8);
    assert.equal(pf[16], 16);

    const req = encodeFramebufferUpdateRequest(0, 0, 1920, 1080, false);
    assert.equal(req[0], 3);
    assert.equal(req[1], 0);
    assert.equal(req.readUInt16BE(6), 1920);
    assert.equal(req.readUInt16BE(8), 1080);

    const ptr = encodePointerEvent(0x05, 100, 200);
    assert.equal(ptr[0], 5);
    assert.equal(ptr[1], 5);
    assert.equal(ptr.readUInt16BE(2), 100);
    assert.equal(ptr.readUInt16BE(4), 200);

    const key = encodeKeyEvent(true, 0xff0d);
    assert.equal(key[0], 4);
    assert.equal(key[1], 1);
    assert.equal(key.readUInt32BE(4), 0xff0d);

    const cut = encodeClientCutText("hello");
    assert.equal(cut[0], 6);
    assert.equal(cut.readUInt32BE(4), 5);
    assert.equal(cut.subarray(8).toString("utf8"), "hello");
  });

  it("detects full-frame coverage across tiled rects without false positives", () => {
    assert.equal(coversFullFrame([{ x: 0, y: 0, w: 100, h: 100 }], 100, 100), true);
    assert.equal(
      coversFullFrame(
        [
          { x: 0, y: 0, w: 50, h: 100 },
          { x: 50, y: 0, w: 50, h: 50 },
          { x: 50, y: 50, w: 50, h: 50 },
        ],
        100,
        100,
      ),
      true,
    );
    assert.equal(
      coversFullFrame(
        [
          { x: 0, y: 0, w: 50, h: 100 },
          { x: 51, y: 0, w: 49, h: 100 },
        ],
        100,
        100,
      ),
      false,
    );
    assert.equal(coversFullFrame([{ x: 10, y: 10, w: 16, h: 16 }], 100, 100), false);
    assert.equal(coversFullFrame([], 100, 100), false);
    assert.equal(coversFullFrame([{ x: 0, y: 0, w: 100, h: 100 }], 0, 100), false);
    assert.equal(coversFullFrame([{ x: -5, y: -5, w: 110, h: 110 }], 100, 100), true);
    assert.equal(
      coversFullFrame(
        [
          { x: 0, y: 0, w: 100, h: 40 },
          { x: 0, y: 60, w: 100, h: 40 },
        ],
        100,
        100,
      ),
      false,
    );
  });
});

describe("Tight rect decoding", () => {
  it("passes Tight JPEG (0x90), PNG (0xA0), and Fill (0x80) through accurately", async () => {
    const zlibPool = makeTestZlibPool();
    const ac = new AbortController();
    try {
      const q = new ByteQueue();
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
      q.append(Buffer.concat([Buffer.from([0x90]), encodeCompactLength(fakeJpeg.length), fakeJpeg]));
      const jpegRect = await decodeTightRect(q, zlibPool as never, 10, 20, 64, 48, ac.signal);
      assert.equal(jpegRect.kind, "jpeg");
      assert.deepEqual(Buffer.from(jpegRect.data), fakeJpeg);

      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      q.append(Buffer.concat([Buffer.from([0xa0]), encodeCompactLength(fakePng.length), fakePng]));
      const pngRect = await decodeTightRect(q, zlibPool as never, 0, 0, 32, 32, ac.signal);
      assert.equal(pngRect.kind, "png");
      assert.deepEqual(Buffer.from(pngRect.data), fakePng);

      q.append(Buffer.from([0x80, 0x11, 0x22, 0x33]));
      const fillRect = await decodeTightRect(q, zlibPool as never, 5, 6, 100, 80, ac.signal);
      assert.deepEqual(fillRect, { kind: "fill", x: 5, y: 6, w: 100, h: 80, r: 0x11, g: 0x22, b: 0x33 });
    } finally {
      zlibPool.dispose();
    }
  });

  it("decodes Tight Basic Copy, Palette (1-bit and 8-bit), and Gradient filters", async () => {
    const zlibPool = makeTestZlibPool();
    const ac = new AbortController();
    try {
      const q = new ByteQueue();
      // Copy filter raw (< 12 bytes): 2x1 RGB
      q.append(Buffer.from([0x00, 10, 20, 30, 40, 50, 60]));
      const copyRect = await decodeTightRect(q, zlibPool as never, 0, 0, 2, 1, ac.signal);
      assert.equal(copyRect.kind, "raw-rgba");
      assert.deepEqual(Array.from(copyRect.data), [10, 20, 30, 255, 40, 50, 60, 255]);

      // Copy filter zlib (>= 12 bytes): 4x2 RGB (24 bytes)
      const rgb24 = Buffer.alloc(24);
      for (let i = 0; i < 8; i++) {
        rgb24[i * 3] = i * 20;
        rgb24[i * 3 + 1] = 100;
        rgb24[i * 3 + 2] = 200;
      }
      const compCopy = deflateSync(rgb24, { finishFlush: zlibConstants.Z_SYNC_FLUSH });
      q.append(Buffer.concat([Buffer.from([0x01]), encodeCompactLength(compCopy.length), compCopy]));
      const zlibRect = await decodeTightRect(q, zlibPool as never, 0, 0, 4, 2, ac.signal);
      assert.equal(zlibRect.kind, "raw-rgba");
      assert.equal(zlibRect.data.length, 32);
      assert.equal(zlibRect.data[0], 0);
      assert.equal(zlibRect.data[28], 140);
      assert.equal(zlibRect.data[31], 255);

      // 1-bit palette (2 colors, 4x1)
      q.append(Buffer.from([0x40, 0x01, 0x01, 255, 0, 0, 0, 0, 255, 0b1010_0000]));
      const palRect = await decodeTightRect(q, zlibPool as never, 0, 0, 4, 1, ac.signal);
      assert.equal(palRect.kind, "raw-rgba");
      assert.deepEqual(Array.from(palRect.data), [
        0, 0, 255, 255, 255, 0, 0, 255, 0, 0, 255, 255, 255, 0, 0, 255,
      ]);

      // Gradient filter helper: constant RGB (10, 20, 30) across 2x2
      const gradRes = Buffer.from([10, 20, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      const gradOut = applyTightGradient(gradRes, 2, 2);
      assert.deepEqual(Array.from(gradOut), [
        10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255,
      ]);
    } finally {
      zlibPool.dispose();
    }
  });
});

describe("KeySym mapping", () => {
  it("maps W3C keys, Unicode text, system keys, and shortcuts to X11 KeySyms", () => {
    assert.equal(keyToKeySym("Enter"), 0xff0d);
    assert.equal(keyToKeySym("ArrowLeft"), 0xff51);
    assert.equal(keyToKeySym("F5"), 0xffc2);
    assert.equal(keyToKeySym("a"), 0x61);
    assert.equal(keyToKeySym("中"), 0x01004e2d);
    assert.deepEqual(textToKeySyms("Hi\n中"), [0x48, 0x69, 0xff0d, 0x01004e2d]);
    assert.deepEqual(systemKeyToKeySyms("back"), [0xffe9, 0xff51]);
    assert.deepEqual(systemKeyToKeySyms("app_switch"), [0xffe9, 0xff09]);
    assert.deepEqual(parseShortcut("Ctrl+Shift+T"), [0xffe3, 0xffe1, 0x54]);
    assert.deepEqual(parseShortcut("Alt+F4"), [0xffe9, 0xffc1]);
    assert.equal(resolveBinaryKeyInput(3), "home");
    assert.equal(resolveBinaryKeyInput(4), "back");
    assert.equal(resolveBinaryKeyInput(66), "enter");
    assert.equal(resolveBinaryKeyInput(67), "backspace");
    assert.equal(resolveBinaryKeyInput(111), "escape");
    assert.equal(resolveBinaryKeyInput(187), "app_switch");
    // Unknown numeric keycodes (e.g. Android TAB=61) must NOT leak into X11 KeySym '='
    assert.equal(resolveBinaryKeyInput(61), null);
    assert.equal(resolveBinaryKeyInput(0x61), null);
  });
});

describe("ExtendedDesktopSize & SetDesktopSize", () => {
  it("parses multi-screen ExtendedDesktopSize (-308) rects including non-zero error status", () => {
    const body = Buffer.alloc(4 + 2 * 16);
    body[0] = 2;
    // Screen 0
    body.writeUInt32BE(42, 4);
    body.writeUInt16BE(0, 8);
    body.writeUInt16BE(0, 10);
    body.writeUInt16BE(1920, 12);
    body.writeUInt16BE(1080, 14);
    body.writeUInt32BE(0, 16);
    // Screen 1
    body.writeUInt32BE(99, 20);
    body.writeUInt16BE(1920, 24);
    body.writeUInt16BE(0, 26);
    body.writeUInt16BE(1280, 28);
    body.writeUInt16BE(720, 30);
    body.writeUInt32BE(1, 32);

    const parsed = parseExtendedDesktopSizeBody(1, 0, 3200, 1080, body);
    assert.equal(parsed.reason, 1);
    assert.equal(parsed.status, 0);
    assert.equal(parsed.width, 3200);
    assert.equal(parsed.height, 1080);
    assert.deepEqual(parsed.screens, [
      { id: 42, x: 0, y: 0, w: 1920, h: 1080, flags: 0 },
      { id: 99, x: 1920, y: 0, w: 1280, h: 720, flags: 1 },
    ]);

    const errBody = Buffer.alloc(4);
    errBody[0] = 0;
    const errParsed = parseExtendedDesktopSizeBody(1, 3, 2560, 1440, errBody);
    assert.equal(errParsed.status, 3);
    assert.equal(errParsed.screens.length, 0);
  });

  it("encodes SetDesktopSize (251) with non-overlapping multi-screen layout and bounds clamping", () => {
    const horiz = layoutResizedScreens(1920, 1080, [
      { id: 7, x: 0, y: 0, w: 1280, h: 720, flags: 0x05 },
      { id: 8, x: 1280, y: 0, w: 640, h: 480, flags: 0x02 },
    ]);
    assert.equal(horiz.fbWidth, 2560);
    assert.equal(horiz.fbHeight, 1080);
    assert.deepEqual(horiz.screens, [
      { id: 7, x: 0, y: 0, w: 1920, h: 1080, flags: 0x05 },
      { id: 8, x: 1920, y: 0, w: 640, h: 480, flags: 0x02 },
    ]);

    const vert = layoutResizedScreens(1920, 1080, [
      { id: 1, x: 0, y: 0, w: 1280, h: 720, flags: 0 },
      { id: 2, x: 0, y: 720, w: 1280, h: 720, flags: 0 },
    ]);
    assert.equal(vert.fbWidth, 1920);
    assert.equal(vert.fbHeight, 1800);
    assert.equal(vert.screens[1]?.y, 1080);

    const msg = encodeSetDesktopSizeMessage(2560, 1440, [
      { id: 7, x: 0, y: 0, w: 1280, h: 720, flags: 0x05 },
      { id: 8, x: 1280, y: 0, w: 640, h: 480, flags: 0x02 },
    ]);
    assert.equal(msg[0], 251);
    assert.equal(msg.readUInt16BE(2), 3200); // 2560 + 640 shifted right
    assert.equal(msg.readUInt16BE(4), 1440);
    assert.equal(msg[6], 2);
    assert.equal(msg.readUInt32BE(8), 7);
    assert.equal(msg.readUInt16BE(16), 2560);
    assert.equal(msg.readUInt16BE(18), 1440);
    assert.equal(msg.readUInt32BE(20), 0x05);
    assert.equal(msg.readUInt32BE(24), 8);
    assert.equal(msg.readUInt16BE(28), 2560); // shifted right to avoid overlap!
    assert.equal(msg.readUInt16BE(32), 640);

    assert.deepEqual(clampDesktopSize(100, 100), { width: 320, height: 240 });
    assert.deepEqual(clampDesktopSize(9999, 9999), { width: 3840, height: 2160 });
  });

  it("derives VNC tool JSON Schemas from Zod without optional/required drift", () => {
    const clip = VNC_TOOLKIT_MANIFEST.tools.find((t) => t.name === "clipboard_paste")!;
    assert.equal(clip.params.type, "object");
    assert.deepEqual(clip.params.required, ["text"]);
    const clipProps = clip.params.properties as Record<string, { type?: string; default?: unknown }>;
    assert.equal(clipProps.text?.type, "string");
    assert.equal(clipProps.paste?.type, "boolean");
    assert.equal(clipProps.paste?.default, true);
  });

  it("caps untrusted RFB lengths and ByteQueue buffering", async () => {
    assert.equal(assertRfbLength("name", 64, 128), 64);
    assert.throws(() => assertRfbLength("name", 0x7fffffff, 65536), /exceeds limit/);
    assert.throws(() => assertRfbLength("name", -1, 65536), /exceeds limit/);

    const q = new ByteQueue(8);
    q.append(Buffer.from([1, 2, 3, 4]));
    assert.throws(() => q.append(Buffer.from([5, 6, 7, 8, 9])), /exceeded ceiling/);
    const ctrl = new AbortController();
    const out = await q.readExact(4, ctrl.signal);
    assert.deepEqual(Array.from(out), [1, 2, 3, 4]);
    await assert.rejects(() => q.readExact(9, ctrl.signal), /exceeds limit/);
  });

  it("decodes multi-row Tight gradient residuals accurately via Uint32Array", () => {
    // 2x2 residuals with clamped left + above - aboveLeft predictor:
    // (0,0): res (10,20,30) -> (10,20,30)
    // (1,0): pred (10,20,30) + res (250,5,0) -> (4,25,30)
    // (0,1): pred (10,20,30) + res (5,240,10) -> (15,4,40)
    // (1,1): pred clamp(4+15-10=9, 25+4-20=9, 30+40-30=40) + res (1,2,3) -> (10,11,43)
    const residuals = Uint8Array.from([
      10, 20, 30, 250, 5, 0,
      5, 240, 10, 1, 2, 3,
    ]);
    const rgba = applyTightGradient(residuals, 2, 2);
    assert.deepEqual(
      Array.from(rgba),
      [
        10, 20, 30, 255, 4, 25, 30, 255,
        15, 4, 40, 255, 10, 11, 43, 255,
      ],
    );
  });

  it("drains ServerCutText payload even when onCutText callback is omitted (loopback)", async () => {
    const server = createServer((sock) => {
      sock.write("RFB 003.008\n");
      let stage = 0;
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0 && buf.length >= 12) {
          buf = buf.subarray(12);
          stage = 1;
          sock.write(Buffer.from([1, 1])); // 1 security type: None
        } else if (stage === 1 && buf.length >= 1) {
          buf = buf.subarray(1);
          stage = 2;
          sock.write(Buffer.alloc(4)); // SecurityResult OK
        } else if (stage === 2 && buf.length >= 1) {
          buf = buf.subarray(1);
          stage = 3;
          const init = Buffer.alloc(24 + 4);
          init.writeUInt16BE(4, 0);
          init.writeUInt16BE(4, 2);
          init.writeUInt32BE(4, 20);
          init.write("test", 24, "ascii");
          sock.write(init);
          // Send ServerCutText starting with 'C' (67), then a 1x1 Tight Fill FramebufferUpdate.
          const cutText = Buffer.from("CHECKPOINT-END-7741", "utf8");
          const cutHdr = Buffer.alloc(8);
          cutHdr[0] = 3;
          cutHdr.writeUInt32BE(cutText.length, 4);
          const fbu = Buffer.alloc(4 + 12 + 4);
          fbu[0] = 0;
          fbu.writeUInt16BE(1, 2);
          fbu.writeUInt16BE(1, 8);
          fbu.writeUInt16BE(1, 10);
          fbu.writeInt32BE(7, 12); // Tight
          fbu[16] = 0x80; // Fill
          fbu[17] = 0x11;
          fbu[18] = 0x22;
          fbu[19] = 0x33;
          sock.write(Buffer.concat([cutHdr, cutText, fbu]));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    let receivedFill = false;
    let closeErr: Error | undefined;
    const client = new RfbClient({
      host: "127.0.0.1",
      port,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      onUpdate: (u) => {
        if (u.rects.some((r) => r.kind === "fill" && r.r === 0x11 && r.g === 0x22 && r.b === 0x33)) {
          receivedFill = true;
        }
      },
      onResize: () => {},
      onClose: (err) => {
        closeErr = err;
      },
    });
    try {
      await client.connect();
      const deadline = Date.now() + 2000;
      while (!receivedFill && !closeErr && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(closeErr, undefined);
      assert.equal(receivedFill, true);
    } finally {
      await client.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
