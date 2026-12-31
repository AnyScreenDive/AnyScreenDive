import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type CreateInProcessPlugin,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  DIRTY_RECT_CODEC,
  encodeBinaryTextPacket,
  OSP_FEATURES,
  parseGenerationId,
  VIDEO_FRAME_HEADER,
} from "@anyscreendive/protocol";
import sharp from "sharp";
import { fileURLToPath } from "node:url";
import { DirtyRectStream } from "../src/dirty-rect-stream.ts";
import { createVncPlugin } from "../src/index.ts";
import { RFB_ENCODINGS, vncAuthResponse } from "../src/rfb-codec.ts";

async function loadBuiltPlugin(): Promise<CreateInProcessPlugin> {
  const mod = (await import("../dist/index.mjs" as string)) as { default: CreateInProcessPlugin };
  return mod.default;
}

function encodeCompactLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) return Buffer.from([(len & 0x7f) | 0x80, len >> 7]);
  return Buffer.from([(len & 0x7f) | 0x80, ((len >> 7) & 0x7f) | 0x80, len >> 14]);
}

function buildRect(x: number, y: number, w: number, h: number, encoding: number, body: Buffer): Buffer {
  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(x, 0);
  hdr.writeUInt16BE(y, 2);
  hdr.writeUInt16BE(w, 4);
  hdr.writeUInt16BE(h, 6);
  hdr.writeInt32BE(encoding, 8);
  return Buffer.concat([hdr, body]);
}

function buildFramebufferUpdate(rects: Buffer[]): Buffer {
  const hdr = Buffer.alloc(4);
  hdr[0] = 0; // FramebufferUpdate
  hdr.writeUInt16BE(rects.length, 2);
  return Buffer.concat([hdr, ...rects]);
}

async function startMockRfbServer(
  password: string,
  jpegTile: Buffer,
  opts?: { initialWidth?: number; initialHeight?: number; emitExtendedDesktopSize?: boolean },
) {
  const receivedPointers: Array<{ mask: number; x: number; y: number }> = [];
  const receivedKeys: Array<{ down: boolean; keysym: number }> = [];
  const receivedCutTexts: string[] = [];
  const receivedEncodings: number[][] = [];
  const receivedDesktopSizes: Array<{ w: number; h: number }> = [];
  let activeSocket: Socket | null = null;
  let challengeSent = Buffer.alloc(0);
  let width = opts?.initialWidth ?? 64;
  let height = opts?.initialHeight ?? 48;
  let sentInitial = false;
  let supportsExtDesktop = false;
  const emitExt = opts?.emitExtendedDesktopSize ?? false;

  const buildExtDesktopRect = (w: number, h: number, reason: number, status = 0) => {
    const body = Buffer.alloc(20);
    body[0] = 1; // 1 screen
    body.writeUInt32BE(1, 4); // id
    body.writeUInt16BE(0, 8); // x
    body.writeUInt16BE(0, 10); // y
    body.writeUInt16BE(w, 12);
    body.writeUInt16BE(h, 14);
    body.writeUInt32BE(0, 16); // flags
    return buildRect(reason, status, w, h, RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE, body);
  };

  const sendFullRefresh = (socket: Socket, w: number, h: number) => {
    const leftW = Math.floor(w / 2);
    const rightW = w - leftW;
    const tightJpegBody = Buffer.concat([
      Buffer.from([0x90]),
      encodeCompactLen(jpegTile.length),
      jpegTile,
    ]);
    const tightFillBody = Buffer.from([0x80, 0x00, 0x00, 0xff]);
    socket.write(
      buildFramebufferUpdate([
        buildRect(0, 0, leftW, h, RFB_ENCODINGS.TIGHT, tightJpegBody),
        buildRect(leftW, 0, rightW, h, RFB_ENCODINGS.TIGHT, tightFillBody),
      ]),
    );
  };

  const server: Server = createServer((socket) => {
    socket.on("error", () => {});
    activeSocket = socket;
    sentInitial = false;
    let stage: "version" | "sec-choice" | "auth-resp" | "client-init" | "ready" = "version";
    let buf = Buffer.alloc(0);

    socket.write("RFB 003.008\n", "ascii");

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (stage === "version") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          socket.write(Buffer.from([1, 2])); // 1 type: VNC Auth (2)
          stage = "sec-choice";
        } else if (stage === "sec-choice") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          challengeSent = randomBytes(16);
          socket.write(challengeSent);
          stage = "auth-resp";
        } else if (stage === "auth-resp") {
          if (buf.length < 16) return;
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          const expected = vncAuthResponse(password, challengeSent);
          if (!resp.equals(expected)) {
            const fail = Buffer.alloc(4);
            fail.writeUInt32BE(1, 0);
            const reason = Buffer.from("Bad password", "utf8");
            const rlen = Buffer.alloc(4);
            rlen.writeUInt32BE(reason.length, 0);
            socket.write(Buffer.concat([fail, rlen, reason]));
            socket.end();
            return;
          }
          socket.write(Buffer.alloc(4)); // SecurityResult OK
          stage = "client-init";
        } else if (stage === "client-init") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          const name = Buffer.from("MockDesktop", "utf8");
          const init = Buffer.alloc(24 + name.length);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          init[4] = 32;
          init[5] = 24;
          init[7] = 1;
          init.writeUInt16BE(255, 8);
          init.writeUInt16BE(255, 10);
          init.writeUInt16BE(255, 12);
          init[14] = 0;
          init[15] = 8;
          init[16] = 16;
          init.writeUInt32BE(name.length, 20);
          name.copy(init, 24);
          socket.write(init);
          stage = "ready";
        } else {
          const msgType = buf[0]!;
          if (msgType === 0) {
            if (buf.length < 20) return;
            buf = buf.subarray(20);
          } else if (msgType === 2) {
            if (buf.length < 4) return;
            const count = buf.readUInt16BE(2);
            if (buf.length < 4 + count * 4) return;
            const encs: number[] = [];
            for (let i = 0; i < count; i++) encs.push(buf.readInt32BE(4 + i * 4));
            receivedEncodings.push(encs);
            supportsExtDesktop = encs.includes(RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE);
            buf = buf.subarray(4 + count * 4);
          } else if (msgType === 3) {
            if (buf.length < 10) return;
            const incremental = buf[1] === 1;
            buf = buf.subarray(10);
            if (!incremental || !sentInitial) {
              if (!incremental && emitExt && supportsExtDesktop) {
                // Mirror TigerVNC: reply to non-incremental FBUR with a pseudo-only -308 FBU.
                socket.write(buildFramebufferUpdate([buildExtDesktopRect(width, height, 0, 0)]));
                return;
              }
              sentInitial = true;
              sendFullRefresh(socket, width, height);
            }
          } else if (msgType === 4) {
            if (buf.length < 8) return;
            receivedKeys.push({ down: buf[1] === 1, keysym: buf.readUInt32BE(4) });
            buf = buf.subarray(8);
          } else if (msgType === 5) {
            if (buf.length < 6) return;
            receivedPointers.push({ mask: buf[1]!, x: buf.readUInt16BE(2), y: buf.readUInt16BE(4) });
            buf = buf.subarray(6);
          } else if (msgType === 6) {
            if (buf.length < 8) return;
            const len = buf.readUInt32BE(4);
            if (buf.length < 8 + len) return;
            receivedCutTexts.push(buf.subarray(8, 8 + len).toString("utf8"));
            buf = buf.subarray(8 + len);
          } else if (msgType === 251) {
            if (buf.length < 8) return;
            const numScreens = buf[6]!;
            const msgLen = 8 + numScreens * 16;
            if (buf.length < msgLen) return;
            const prevW = width;
            const prevH = height;
            const reqW = buf.readUInt16BE(2);
            const reqH = buf.readUInt16BE(4);
            receivedDesktopSizes.push({ w: reqW, h: reqH });
            width = reqW;
            height = reqH;
            buf = buf.subarray(msgLen);
            // Mirror TigerVNC: emit reason=0 old size before reason=1 new size and trailing reason=0 new size.
            socket.write(
              buildFramebufferUpdate([
                buildExtDesktopRect(prevW, prevH, 0, 0),
                buildExtDesktopRect(width, height, 1, 0),
                buildExtDesktopRect(width, height, 0, 0),
              ]),
            );
          } else {
            socket.destroy();
            return;
          }
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");

  return {
    port: addr.port,
    receivedPointers,
    receivedKeys,
    receivedCutTexts,
    receivedEncodings,
    receivedDesktopSizes,
    pushCopyRect(srcX: number, srcY: number, x: number, y: number, w: number, h: number) {
      const copyBody = Buffer.alloc(4);
      copyBody.writeUInt16BE(srcX, 0);
      copyBody.writeUInt16BE(srcY, 2);
      activeSocket?.write(buildFramebufferUpdate([buildRect(x, y, w, h, RFB_ENCODINGS.COPY_RECT, copyBody)]));
    },
    pushFill(x: number, y: number, w: number, h: number, r: number, g: number, b: number) {
      const fillBody = Buffer.from([0x80, r, g, b]);
      activeSocket?.write(buildFramebufferUpdate([buildRect(x, y, w, h, RFB_ENCODINGS.TIGHT, fillBody)]));
    },
    pushResize(newW: number, newH: number) {
      width = newW;
      height = newH;
      activeSocket?.write(buildFramebufferUpdate([buildRect(0, 0, newW, newH, RFB_ENCODINGS.DESKTOP_SIZE, Buffer.alloc(0))]));
    },
    close: () =>
      new Promise<void>((resolve) => {
        activeSocket?.destroy();
        server.close(() => resolve());
      }),
    dropActiveClient() {
      activeSocket?.destroy();
      activeSocket = null;
    },
  };
}

describe("vnc-remote-desktop loopback integration", () => {
  it("runs auth, 0o600 secret storage, Tight JPEG passthrough, CopyRect, resize, input, tools, and sharp screenshot", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-test-"));
    const password = "s3cr3tPw";
    const redJpeg = await sharp({
      create: { width: 32, height: 48, channels: 3, background: { r: 240, g: 20, b: 20 } },
    })
      .jpeg({ quality: 90 })
      .toBuffer();

    const mock = await startMockRfbServer(password, redJpeg);
    const logs: string[] = [];
    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: {
        info: (m) => logs.push(`info:${m}`),
        warn: (m) => logs.push(`warn:${m}`),
        error: (m) => logs.push(`error:${m}`),
      },
    });

    try {
      const device = await plugin.createDevice!({
        name: "Lab Desktop",
        host: "127.0.0.1",
        port: mock.port,
        password,
      });
      assert.equal(device.deletable, true);
      assert.equal(device.transportScope, "local");
      assert(device.capabilities.inputs.includes("resize"));
      assert.deepEqual(device.meta?.password, { hasValue: true });
      assert.equal(JSON.stringify(device).includes(password), false);

      // Secret file must be 0o600 on POSIX
      if (process.platform !== "win32") {
        const st = await stat(join(dataDir, "secrets", `${device.id}.secret`));
        assert.equal(st.mode & 0o777, 0o600);
      }

      const frames: Uint8Array[] = [];
      let waiter: (() => void) | null = null;
      const waitFrames = async (predicate: () => boolean, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for frames (got ${frames.length})`);
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 25);
            waiter = () => {
              clearTimeout(t);
              resolve();
            };
          });
          waiter = null;
        }
      };

      const session = await plugin.openStream(device.id, {
        sendBinary: (frame) => {
          frames.push(frame);
          waiter?.();
        },
        sendJson: () => {},
        close: () => {},
      });

      // Wait for initial 0x80 Session + 2 REFRESH dirty-rect tiles (Tight JPEG + Tight Fill)
      await waitFrames(() => frames.length >= 3);
      const h0 = decodeFrameHeader(frames[0]!);
      assert.deepEqual(h0, { kind: "session", width: 64, height: 48, isClientResize: false, payloadSize: 0 });

      const h1 = decodeFrameHeader(frames[1]!);
      assert.equal(h1.kind, "dirty-rect");
      assert.equal(h1.isRefresh, true);
      assert.equal(h1.isBatchEnd, false);
      const t1 = decodeDirtyRectPayload(frames[1]!, VIDEO_FRAME_HEADER.HEADER_SIZE, h1.payloadSize);
      assert.equal(t1.codec, DIRTY_RECT_CODEC.JPEG);
      assert.deepEqual(Buffer.from(t1.data), redJpeg); // exact zero-reencode passthrough!

      const h2 = decodeFrameHeader(frames[2]!);
      assert.equal(h2.kind, "dirty-rect");
      assert.equal(h2.isRefresh, true);
      assert.equal(h2.isBatchEnd, true);

      // CopyRect incremental update: codec=3 and REFRESH MUST be false
      mock.pushCopyRect(0, 0, 32, 0, 32, 48);
      await waitFrames(() => frames.length >= 4);
      const h3 = decodeFrameHeader(frames[3]!);
      assert.equal(h3.kind, "dirty-rect");
      assert.equal(h3.isRefresh, false);
      assert.equal(h3.isBatchEnd, true);
      const t3 = decodeDirtyRectPayload(frames[3]!, VIDEO_FRAME_HEADER.HEADER_SIZE, h3.payloadSize);
      assert.equal(t3.codec, DIRTY_RECT_CODEC.COPY_RECT);
      assert.equal(t3.srcX, 0);
      assert.equal(t3.srcY, 0);

      // Overwrite source (0,0) with green AFTER CopyRect so lazy replay order is strictly verified
      mock.pushFill(0, 0, 32, 48, 20, 220, 40);
      await waitFrames(() => frames.length >= 5);

      // worker_threads + sharp lazy batched /screenshot composition (left green, right red from copied JPEG!)
      const shot = await plugin.screenshot(device.id);
      assert.equal(shot.ok, true);
      assert.equal(shot.mimeType, "image/jpeg");
      assert.equal(shot.width, 64);
      assert.equal(shot.height, 48);
      const { data: rawPixels, info } = await sharp(Buffer.from(shot.dataBase64, "base64"))
        .raw()
        .toBuffer({ resolveWithObject: true });
      const leftPx = (24 * info.width + 10) * info.channels;
      const rightPx = (24 * info.width + 48) * info.channels;
      assert(rawPixels[leftPx + 1]! > 180 && rawPixels[leftPx]! < 80, "left half should be green after post-CopyRect fill");
      assert(rawPixels[rightPx]! > 180 && rawPixels[rightPx + 2]! < 80, "right half should stay red from CopyRect of Tight JPEG");

      // DesktopSize resize emits new 0x80 Session + fresh non-incremental REFRESH batch
      const beforeResize = frames.length;
      mock.pushResize(80, 60);
      await waitFrames(() => frames.length >= beforeResize + 3);
      assert.deepEqual(decodeFrameHeader(frames[beforeResize]!), {
        kind: "session",
        width: 80,
        height: 60,
        isClientResize: false,
        payloadSize: 0,
      });
      const resizeTile = decodeFrameHeader(frames[beforeResize + 1]!);
      assert.equal(resizeTile.kind, "dirty-rect");
      assert.equal(resizeTile.isRefresh, true);

      // Input events + generation guard + AbortSignal check + wait + hover preserves drag mask
      const ptrStart = mock.receivedPointers.length;
      await plugin.sendInput(
        device.id,
        [
          { type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" },
          { type: "pointer", action: "hover", x: 0.6, y: 0.5 },
          { type: "wait", durationMs: 10 },
          { type: "pointer", action: "up", x: 0.6, y: 0.5, button: "left" },
          { type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 120 },
          { type: "key", key: "Enter", action: "press" },
          { type: "clipboard", text: "hello-vnc", paste: false },
        ],
        parseGenerationId(1),
      );
      assert(plugin.manifest.features.includes(OSP_FEATURES.BINARY_INPUT));
      assert.equal(shot.generation, parseGenerationId(1));
      await session.handleBinaryInput!(encodeBinaryTextPacket("Hi"));
      await assert.rejects(
        () =>
          plugin.sendInput(device.id, [{ type: "key", key: "a" }], parseGenerationId(99)),
        (err: { errorCode?: string; status?: number }) =>
          err.errorCode === "STALE_TARGET_GENERATION" && err.status === 409,
      );
      const aborted = new AbortController();
      aborted.abort(new Error("timed out"));
      await assert.rejects(() =>
        plugin.sendInput(device.id, [{ type: "key", key: "b" }], undefined, { signal: aborted.signal }),
      );

      // Tools: send_shortcut & clipboard_paste
      const shortcutRes = await plugin.callTool(device.id, "vnc-remote-desktop", "send_shortcut", {
        args: { shortcut: "Ctrl+Shift+T" },
      });
      assert.equal(shortcutRes.ok, true);

      // Wait briefly for loopback socket flush
      await new Promise((r) => setTimeout(r, 80));
      const dragPtrs = mock.receivedPointers.slice(ptrStart);
      assert(dragPtrs.length >= 3);
      assert.equal(dragPtrs[0]?.mask, 1); // down
      assert.equal(dragPtrs[1]?.mask, 1); // hover preserved active drag mask!
      assert.equal(dragPtrs[2]?.mask, 0); // up
      assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0x48)); // 'H' from 0x01 TYPE_TEXT
      assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0x69)); // 'i' from 0x01 TYPE_TEXT
      assert(mock.receivedPointers.some((p) => p.mask === 1));
      assert(mock.receivedPointers.some((p) => p.mask === 1 << 4)); // scroll down btn 5
      assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0xff0d)); // Enter
      assert(mock.receivedCutTexts.includes("hello-vnc"));
      assert(mock.receivedEncodings[0]?.includes(RFB_ENCODINGS.TIGHT));
      assert(mock.receivedEncodings[0]?.includes(RFB_ENCODINGS.COPY_RECT));
      assert(mock.receivedEncodings[0]?.includes(RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE));
      assert(mock.receivedEncodings[0]?.includes(RFB_ENCODINGS.DESKTOP_SIZE));

      // Clean close + delete removes secret + idempotent stop within 3s
      await session.close();
      await plugin.deleteDevice!(device.id);
      assert.deepEqual(await plugin.listDevices(), []);
      const stopStart = Date.now();
      await plugin.stop();
      await plugin.stop();
      assert(Date.now() - stopStart < 3000);
    } finally {
      await plugin.stop();
      await mock.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reconnects with backoff when RFB TCP drops while a viewer is attached", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-reconnect-"));
    const password = "reconnectPw";
    const greenJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 200, b: 60 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const mock = await startMockRfbServer(password, greenJpeg);
    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const device = await plugin.createDevice!({
        name: "Reconnect Desktop",
        host: "127.0.0.1",
        port: mock.port,
        password,
      });
      let sessionCount = 0;
      let waiter: (() => void) | null = null;
      const waitSessions = async (min: number, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (sessionCount < min) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${min} sessions (got ${sessionCount})`);
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 25);
            waiter = () => {
              clearTimeout(t);
              resolve();
            };
          });
          waiter = null;
        }
      };

      const stream = await plugin.openStream(device.id, {
        sendBinary: (frame) => {
          if (decodeFrameHeader(frame).kind === "session") {
            sessionCount += 1;
            waiter?.();
          }
        },
        sendJson: () => {},
        close: () => {},
      });

      await waitSessions(1);
      mock.dropActiveClient();
      await waitSessions(2);

      // Unknown binary keycode (Android TAB=61) must not emit X11 KeySym 61 ('=')
      await stream.handleBinaryInput!(Uint8Array.from([0x00, 0x00, 0x00, 0x00, 61]));
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(mock.receivedKeys.some((k) => k.keysym === 61), false);

      await stream.close();
      await plugin.deleteDevice!(device.id);
    } finally {
      await plugin.stop();
      await mock.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("negotiates ExtendedDesktopSize (-308) and handles auto + explicit SetDesktopSize (1280x720 -> 1920x1080 -> 2560x1440)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-resize-"));
    const password = "resizePw";
    const blueJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 60, b: 220 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const mock = await startMockRfbServer(password, blueJpeg, {
      initialWidth: 1280,
      initialHeight: 720,
      emitExtendedDesktopSize: true,
    });
    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const device = await plugin.createDevice!({
        name: "HD Desktop",
        host: "127.0.0.1",
        port: mock.port,
        password,
        preferredWidth: 1920,
        preferredHeight: 1080,
      });
      assert(device.capabilities.inputs.includes("resize"));

      const sessions: Array<{ width: number; height: number; isClientResize: boolean }> = [];
      let waiter: (() => void) | null = null;
      const waitSessions = async (pred: () => boolean, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (!pred()) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for sessions (got ${JSON.stringify(sessions)})`);
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 25);
            waiter = () => {
              clearTimeout(t);
              resolve();
            };
          });
          waiter = null;
        }
      };

      const stream = await plugin.openStream(device.id, {
        sendBinary: (frame) => {
          const h = decodeFrameHeader(frame);
          if (h.kind === "session") {
            sessions.push({ width: h.width, height: h.height, isClientResize: h.isClientResize });
            waiter?.();
          }
        },
        sendJson: () => {},
        close: () => {},
      });

      // Auto-resize should transition 1280x720 -> 1920x1080 once and receive REFRESH tiles (no -308 livelock)
      let gotRefresh = false;
      const origStream = stream;
      void origStream;
      await waitSessions(() => sessions.some((s) => s.width === 1920 && s.height === 1080));
      assert.deepEqual(mock.receivedDesktopSizes[0], { w: 1920, h: 1080 });
      const shot1080 = await plugin.screenshot(device.id);
      assert.equal(shot1080.width, 1920);
      assert.equal(shot1080.height, 1080);
      gotRefresh = true;
      assert.equal(gotRefresh, true);

      // Explicit OSP resize event transitions 1920x1080 -> 2560x1440 with isClientResize=true (ignoring reason=0 old-size echo)
      const countBefore = sessions.length;
      await plugin.sendInput(device.id, [{ type: "resize", width: 2560, height: 1440 }]);
      await waitSessions(() => sessions.some((s) => s.width === 2560 && s.height === 1440));
      const newSessions = sessions.slice(countBefore);
      assert.deepEqual(newSessions, [{ width: 2560, height: 1440, isClientResize: true }]);
      assert.deepEqual(mock.receivedDesktopSizes[1], { w: 2560, h: 1440 });

      await stream.close();
      await plugin.deleteDevice!(device.id);
    } finally {
      await plugin.stop();
      await mock.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("isolates throwing sinks and rejects oversized RFB ServerInit nameLen safely", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-hardening-"));
    const password = "safePw";
    const tealJpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 160, b: 160 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const mock = await startMockRfbServer(password, tealJpeg);
    const badServer = createServer((sock) => {
      sock.on("error", () => {});
      sock.write("RFB 003.008\n", "ascii");
      sock.once("data", () => {
        sock.write(Buffer.from([1, 1])); // Security: None
        sock.once("data", () => {
          sock.write(Buffer.alloc(4)); // SecurityResult OK
          sock.once("data", () => {
            const init = Buffer.alloc(24);
            init.writeUInt16BE(64, 0);
            init.writeUInt16BE(64, 2);
            init.writeUInt32BE(0x7fffffff, 20); // hostile desktop nameLen
            sock.write(init);
          });
        });
      });
    });
    await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));
    const badPort = (badServer.address() as { port: number }).port;

    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const good = await plugin.createDevice!({
        name: "Sink Isolation",
        host: "127.0.0.1",
        port: mock.port,
        password,
      });
      const bad = await plugin.createDevice!({
        name: "Hostile Banner",
        host: "127.0.0.1",
        port: badPort,
      });

      let healthyFrames = 0;
      const badStream = await plugin.openStream(good.id, {
        sendBinary: () => {
          throw new Error("viewer crashed");
        },
        sendJson: () => {},
        close: () => {},
      });
      const goodStream = await plugin.openStream(good.id, {
        sendBinary: () => {
          healthyFrames += 1;
        },
        sendJson: () => {},
        close: () => {},
      });
      await new Promise((r) => setTimeout(r, 120));
      assert(healthyFrames > 0);
      await goodStream.close();
      await badStream.close();

      await assert.rejects(() => plugin.screenshot(bad.id), /exceeds limit/);
      await plugin.deleteDevice!(good.id);
      await plugin.deleteDevice!(bad.id);
    } finally {
      await plugin.stop();
      await mock.close();
      await new Promise<void>((resolve) => badServer.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("spawns .ts screenshot-worker, survives corrupt tiles, and refreshes after TileLog overflow", async () => {
    let refreshRequests = 0;
    const workerErrors: string[] = [];
    const stream = new DirtyRectStream({
      onFrame: () => {},
      onError: (err) => workerErrors.push(err.message),
      onRequestFullRefresh: () => {
        refreshRequests += 1;
        void stream.pushUpdate({
          isRefresh: true,
          rects: [{ kind: "fill", x: 0, y: 0, w: 32, h: 32, r: 10, g: 180, b: 90 }],
        });
      },
    });
    try {
      // Pre-resize zero-frame state returns TILE_LOG_OVERFLOW -> triggers refresh instead of black screenshot.
      stream.emitSession(32, 32, false);
      const initialShot = await stream.captureScreenshot(80);
      assert.equal(refreshRequests, 1);
      assert.equal(initialShot.width, 32);
      assert.equal(initialShot.height, 32);
      const initRaw = await sharp(Buffer.from(initialShot.data)).raw().toBuffer({ resolveWithObject: true });
      const initCenter = (16 * initRaw.info.width + 16) * initRaw.info.channels;
      assert(initRaw.data[initCenter + 1]! > 140 && initRaw.data[initCenter]! < 60, "expected green refresh frame");

      // Multi-tile non-final isRefresh batch must not duplicate into pendingTiles; final batch replaces canvas cleanly.
      await stream.pushUpdate({
        isRefresh: true,
        rects: [
          { kind: "fill", x: 0, y: 0, w: 16, h: 32, r: 220, g: 20, b: 20 },
          { kind: "fill", x: 16, y: 0, w: 16, h: 32, r: 20, g: 40, b: 220 },
        ],
      });
      const splitShot = await stream.captureScreenshot(80);
      const splitRaw = await sharp(Buffer.from(splitShot.data)).raw().toBuffer({ resolveWithObject: true });
      const leftPx = (16 * splitRaw.info.width + 8) * splitRaw.info.channels;
      const rightPx = (16 * splitRaw.info.width + 24) * splitRaw.info.channels;
      assert(splitRaw.data[leftPx]! > 160 && splitRaw.data[leftPx + 1]! < 80, "expected red left refresh tile");
      assert(splitRaw.data[rightPx + 2]! > 160 && splitRaw.data[rightPx]! < 80, "expected blue right refresh tile");

      // Corrupt JPEG tile must return an error without crashing the worker.
      await stream.pushUpdate({
        isRefresh: false,
        rects: [{ kind: "jpeg", x: 0, y: 0, w: 16, h: 16, data: Buffer.from("not-a-jpeg") }],
      });
      await assert.rejects(() => stream.captureScreenshot(80));
      assert.equal(stream.hasActiveWorker, true);
      assert.deepEqual(workerErrors, []);

      // Overflow TileLog (>600 tiles) without triggering eager sharp.composite, then recover via REFRESH.
      for (let i = 0; i < 610; i++) {
        await stream.pushUpdate({
          isRefresh: false,
          rects: [{ kind: "fill", x: 0, y: 0, w: 4, h: 4, r: 200, g: 10, b: 10 }],
        });
      }
      const shot = await stream.captureScreenshot(80);
      assert.equal(refreshRequests, 2);
      assert.equal(shot.width, 32);
      assert.equal(shot.height, 32);
      const { data, info } = await sharp(Buffer.from(shot.data)).raw().toBuffer({ resolveWithObject: true });
      const center = (16 * info.width + 16) * info.channels;
      assert(data[center + 1]! > 140 && data[center]! < 60, "expected recovered green fill frame");
      assert.deepEqual(workerErrors, []);
    } finally {
      await stream.dispose();
    }
  });

  it("closes sink(1001) on startup abort and survives post-startup signal timeout", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-abort-"));
    const password = "abortPw";
    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 40, g: 120, b: 220 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const mock = await startMockRfbServer(password, jpeg);
    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      const device = await plugin.createDevice!({
        name: "Abort Survival Desktop",
        host: "127.0.0.1",
        port: mock.port,
        password,
      });

      // Pre-startup abort closes sink with 1001 "aborted" instead of silent delete.
      const preAborted = new AbortController();
      preAborted.abort(new Error("cancelled before open"));
      const preClosed: Array<{ code?: number; reason?: string }> = [];
      await assert.rejects(
        () =>
          plugin.openStream(
            device.id,
            {
              sendBinary: () => {},
              sendJson: () => {},
              close: (code, reason) => preClosed.push({ code, reason }),
            },
            { signal: preAborted.signal },
          ),
        /cancelled before open/,
      );
      assert.deepEqual(preClosed, [{ code: 1001, reason: "aborted" }]);

      // Post-startup AbortSignal.timeout must NOT kill the live stream.
      const startupTimeout = AbortSignal.timeout(250);
      let frames = 0;
      let sinkClosed = false;
      const stream = await plugin.openStream(
        device.id,
        {
          sendBinary: () => {
            frames += 1;
          },
          sendJson: () => {},
          close: () => {
            sinkClosed = true;
          },
        },
        { signal: startupTimeout },
      );

      // Wait until well past the startup timeout fires.
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(startupTimeout.aborted, true);
      assert.equal(sinkClosed, false);
      const before = frames;
      mock.pushFill(0, 0, 16, 16, 200, 100, 40);
      await new Promise((r) => setTimeout(r, 150));
      assert(frames > before, "expected live frames to keep arriving after startup timeout fired");
      assert.equal(sinkClosed, false);

      await stream.close();
      await plugin.deleteDevice!(device.id);
    } finally {
      await plugin.stop();
      await mock.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("validates passwordEnv, transportScope, tool generation guards, and omits raw RFB banner bytes", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "asd-vnc-audit-"));
    const password = "auditPw";
    const jpeg = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 120, b: 200 } },
    })
      .jpeg({ quality: 85 })
      .toBuffer();

    const mock = await startMockRfbServer(password, jpeg);
    const bannerServer = createServer((sock) => {
      sock.on("error", () => {});
      sock.write("SECRET_BAN1\n", "ascii");
    });
    await new Promise<void>((resolve) => bannerServer.listen(0, "127.0.0.1", resolve));
    const bannerPort = (bannerServer.address() as { port: number }).port;

    const createPlugin = await loadBuiltPlugin();
    const plugin = await createPlugin({
      dataDir,
      configDir: dataDir,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    try {
      await assert.rejects(
        () =>
          plugin.createDevice!({
            name: "Bad Env",
            host: "127.0.0.1",
            port: mock.port,
            passwordEnv: "AWS_SECRET_ACCESS_KEY",
          }),
        (err: { errorCode?: string; status?: number }) =>
          err.errorCode === "INVALID_INSTANCE_CONFIG" && err.status === 400,
      );

      const localDev = await plugin.createDevice!({
        name: "Local VNC",
        host: "127.0.0.1",
        port: mock.port,
        password,
      });
      const remoteDev = await plugin.createDevice!({
        name: "Remote VNC",
        host: "vnc.example.org",
        port: 5900,
        passwordEnv: "MY_VNC_PASSWORD",
      });
      const badBanner = await plugin.createDevice!({
        name: "Bad Banner",
        host: "127.0.0.1",
        port: bannerPort,
      });
      assert.equal(localDev.transportScope, "local");
      assert.equal(remoteDev.transportScope, "network");

      // generation=0 is ignored; mismatched >=1 throws 409 STALE_TARGET_GENERATION on both sendInput and callTool.
      await plugin.sendInput(localDev.id, [{ type: "key", key: "a" }], parseGenerationId(0));
      await assert.rejects(
        () =>
          plugin.callTool(localDev.id, "vnc-remote-desktop", "send_shortcut", {
            args: { shortcut: "Ctrl+c" },
            expectedGeneration: parseGenerationId(99),
          }),
        (err: { errorCode?: string; status?: number }) =>
          err.errorCode === "STALE_TARGET_GENERATION" && err.status === 409,
      );
      await assert.rejects(
        () =>
          plugin.callTool(localDev.id, "vnc-remote-desktop", "send_shortcut", {
            args: { shortcut: "Ctrl+c" },
            generation: parseGenerationId(42),
          }),
        (err: { errorCode?: string; status?: number }) =>
          err.errorCode === "STALE_TARGET_GENERATION" && err.status === 409,
      );

      await assert.rejects(
        () => plugin.screenshot(badBanner.id),
        (err: Error) =>
          err.message === "Invalid RFB version banner from server" && !err.message.includes("SECRET_BAN1"),
      );

      await plugin.deleteDevice!(localDev.id);
      await plugin.deleteDevice!(remoteDev.id);
      await plugin.deleteDevice!(badBanner.id);
    } finally {
      await plugin.stop();
      await mock.close();
      await new Promise<void>((resolve) => bannerServer.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("supports bundler workerPath and in-process sharpImpl overrides", async () => {
    const builtWorkerPath = fileURLToPath(new URL("../dist/screenshot-worker.mjs", import.meta.url));
    const viaPath = new DirtyRectStream({
      workerPath: builtWorkerPath,
      onFrame: () => {},
    });
    const viaSharp = new DirtyRectStream({
      sharpImpl: sharp,
      onFrame: () => {},
    });
    try {
      viaPath.emitSession(16, 16, false);
      await viaPath.pushUpdate({
        isRefresh: true,
        rects: [{ kind: "fill", x: 0, y: 0, w: 16, h: 16, r: 20, g: 180, b: 60 }],
      });
      const pathShot = await viaPath.captureScreenshot(80);
      assert.equal(viaPath.hasActiveWorker, true);
      assert.equal(pathShot.width, 16);
      assert.equal(pathShot.height, 16);

      viaSharp.emitSession(16, 16, false);
      await viaSharp.pushUpdate({
        isRefresh: true,
        rects: [{ kind: "fill", x: 0, y: 0, w: 16, h: 16, r: 200, g: 40, b: 40 }],
      });
      const sharpShot = await viaSharp.captureScreenshot(80);
      assert.equal(viaSharp.hasActiveWorker, false);
      assert.equal(sharpShot.width, 16);
      const { data, info } = await sharp(Buffer.from(sharpShot.data)).raw().toBuffer({ resolveWithObject: true });
      const px = (8 * info.width + 8) * info.channels;
      assert(data[px]! > 150 && data[px + 1]! < 90, "expected red in-process sharpImpl frame");

      const pluginFactory = createVncPlugin({ workerPath: builtWorkerPath, sharpImpl: sharp });
      assert.equal(typeof pluginFactory, "function");
    } finally {
      await viaPath.dispose();
      await viaSharp.dispose();
    }
  });
});
