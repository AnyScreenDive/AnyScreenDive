import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  type CreateInProcessPlugin,
  type OspDevicePlugin,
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
import { RfbClient } from "../src/rfb-client.ts";
import { RFB_ENCODINGS, vncAuthResponse } from "../src/rfb-codec.ts";

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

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

function makeJpeg(width: number, height: number, r: number, g: number, b: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r, g, b } } }).jpeg({ quality: 85 }).toBuffer();
}

async function setupPlugin(cleanup: AsyncDisposableStack, prefix: string) {
  const dataDir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.defer(() => rm(dataDir, { recursive: true, force: true }));
  const createPlugin = await loadBuiltPlugin();
  const plugin = await createPlugin({ dataDir, configDir: dataDir, logger: silentLogger });
  cleanup.defer(() => plugin.stop());
  return { dataDir, plugin };
}

async function listenServer(cleanup: AsyncDisposableStack, server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.defer(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as { port: number }).port;
}

function connectDevice(plugin: OspDevicePlugin, port: number, password?: string, overrides: Record<string, unknown> = {}) {
  return plugin.createDevice!({ name: "VNC Desktop", host: "127.0.0.1", port, ...(password ? { password } : {}), ...overrides });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const isStaleGeneration = (err: unknown) =>
  (err as { errorCode?: string; status?: number }).errorCode === "STALE_TARGET_GENERATION" && (err as { status?: number }).status === 409;

async function startMockRfbServer(
  password: string,
  jpegTile: Buffer,
  opts?: { initialWidth?: number; initialHeight?: number; emitExtendedDesktopSize?: boolean },
) {
  const receivedPointers: Array<{ mask: number; x: number; y: number }> = [];
  const receivedKeys: Array<{ down: boolean; keysym: number }> = [];
  const receivedCutTexts: Array<{ text: string; atMs: number }> = [];
  const receivedKeyTimes: number[] = [];
  const receivedEncodings: number[][] = [];
  const receivedDesktopSizes: Array<{ w: number; h: number }> = [];
  let activeSocket: Socket | null = null;
  let width = opts?.initialWidth ?? 64;
  let height = opts?.initialHeight ?? 48;
  let sentInitial = false;
  let fburCount = 0;
  let supportsExtDesktop = false;
  const emitExt = opts?.emitExtendedDesktopSize ?? false;

  const extDesktopRect = (w: number, h: number, reason: number, status = 0) => {
    const body = Buffer.alloc(20);
    body[0] = 1; // 1 screen
    body.writeUInt32BE(1, 4); // id
    body.writeUInt16BE(w, 12);
    body.writeUInt16BE(h, 14);
    return buildRect(reason, status, w, h, RFB_ENCODINGS.EXTENDED_DESKTOP_SIZE, body);
  };

  const sendFullRefresh = (socket: Socket, w: number, h: number) => {
    const leftW = Math.floor(w / 2);
    const tightJpegBody = Buffer.concat([Buffer.from([0x90]), encodeCompactLen(jpegTile.length), jpegTile]);
    const tightFillBody = Buffer.from([0x80, 0x00, 0x00, 0xff]);
    socket.write(buildFramebufferUpdate([
      buildRect(0, 0, leftW, h, RFB_ENCODINGS.TIGHT, tightJpegBody),
      buildRect(leftW, 0, w - leftW, h, RFB_ENCODINGS.TIGHT, tightFillBody),
    ]));
  };

  const server: Server = createServer((socket) => {
    socket.on("error", () => {});
    activeSocket = socket;
    sentInitial = false;
    let stage: "version" | "sec-choice" | "auth-resp" | "client-init" | "ready" = "version";
    let challengeSent = Buffer.alloc(0);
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
          if (!resp.equals(vncAuthResponse(password, challengeSent))) {
            const reason = Buffer.from("Bad password", "utf8");
            const head = Buffer.alloc(8);
            head.writeUInt32BE(1, 0);
            head.writeUInt32BE(reason.length, 4);
            socket.write(Buffer.concat([head, reason]));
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
            fburCount += 1;
            const incremental = buf[1] === 1;
            buf = buf.subarray(10);
            if (!incremental || !sentInitial) {
              if (!incremental && emitExt && supportsExtDesktop) {
                // Mirror TigerVNC: reply to non-incremental FBUR with a pseudo-only -308 FBU.
                socket.write(buildFramebufferUpdate([extDesktopRect(width, height, 0, 0)]));
                return;
              }
              sentInitial = true;
              sendFullRefresh(socket, width, height);
            }
          } else if (msgType === 4) {
            if (buf.length < 8) return;
            receivedKeys.push({ down: buf[1] === 1, keysym: buf.readUInt32BE(4) });
            receivedKeyTimes.push(Date.now());
            buf = buf.subarray(8);
          } else if (msgType === 5) {
            if (buf.length < 6) return;
            receivedPointers.push({ mask: buf[1]!, x: buf.readUInt16BE(2), y: buf.readUInt16BE(4) });
            buf = buf.subarray(6);
          } else if (msgType === 6) {
            if (buf.length < 8) return;
            const len = buf.readUInt32BE(4);
            if (buf.length < 8 + len) return;
            receivedCutTexts.push({ text: buf.subarray(8, 8 + len).toString("latin1"), atMs: Date.now() });
            buf = buf.subarray(8 + len);
          } else if (msgType === 251) {
            if (buf.length < 8) return;
            const numScreens = buf[6]!;
            const msgLen = 8 + numScreens * 16;
            if (buf.length < msgLen) return;
            const prevW = width;
            const prevH = height;
            width = buf.readUInt16BE(2);
            height = buf.readUInt16BE(4);
            receivedDesktopSizes.push({ w: width, h: height });
            buf = buf.subarray(msgLen);
            // Mirror TigerVNC: emit reason=0 old size before reason=1 new size and trailing reason=0 new size.
            socket.write(buildFramebufferUpdate([
              extDesktopRect(prevW, prevH, 0, 0),
              extDesktopRect(width, height, 1, 0),
              extDesktopRect(width, height, 0, 0),
            ]));
          } else {
            socket.destroy();
            return;
          }
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  return {
    port,
    get fburCount() {
      return fburCount;
    },
    receivedPointers,
    receivedKeys,
    receivedKeyTimes,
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
      activeSocket?.write(buildFramebufferUpdate([buildRect(x, y, w, h, RFB_ENCODINGS.TIGHT, Buffer.from([0x80, r, g, b]))]));
    },
    pushCutText(text: string) {
      const payload = Buffer.from(text, "latin1");
      const hdr = Buffer.alloc(8);
      hdr[0] = 3; // ServerCutText
      hdr.writeUInt32BE(payload.length, 4);
      activeSocket?.write(Buffer.concat([hdr, payload]));
    },
    pushResize(newW: number, newH: number) {
      width = newW;
      height = newH;
      activeSocket?.write(buildFramebufferUpdate([buildRect(0, 0, newW, newH, RFB_ENCODINGS.DESKTOP_SIZE, Buffer.alloc(0))]));
    },
    close: () => new Promise<void>((resolve) => {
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
    await using cleanup = new AsyncDisposableStack();
    const password = "s3cr3tPw";
    const redJpeg = await makeJpeg(32, 48, 240, 20, 20);
    const mock = await startMockRfbServer(password, redJpeg);
    cleanup.defer(() => mock.close());
    const { dataDir, plugin } = await setupPlugin(cleanup, "asd-vnc-test-");
    const device = await connectDevice(plugin, mock.port, password, { name: "Lab Desktop" });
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
    const jsonEvents: Array<Record<string, unknown>> = [];
    const session = await plugin.openStream(device.id, {
      sendBinary: (frame) => { frames.push(frame); },
      sendJson: (ev) => { jsonEvents.push(ev); },
      close: () => {},
    });

    // Wait for initial 0x80 Session + 2 REFRESH dirty-rect tiles (Tight JPEG + Tight Fill)
    await waitFor(() => frames.length >= 3, "initial frames");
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
    await waitFor(() => frames.length >= 4, "CopyRect frame");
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
    await waitFor(() => frames.length >= 5, "fill frame after CopyRect");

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

    // ServerCutText is drained even though the plugin installs no onCutText callback.
    const beforeCut = frames.length;
    mock.pushCutText("SERVER-CUT-DRAIN");
    mock.pushFill(0, 0, 16, 16, 240, 220, 20);
    await waitFor(() => frames.length >= beforeCut + 1, "frame after ServerCutText");
    const cutFrame = decodeFrameHeader(frames[beforeCut]!);
    assert.equal(cutFrame.kind, "dirty-rect");
    assert.equal(cutFrame.isBatchEnd, true);

    // DesktopSize resize emits new 0x80 Session + fresh non-incremental REFRESH batch
    const beforeResize = frames.length;
    mock.pushResize(80, 60);
    await waitFor(() => frames.length >= beforeResize + 3, "resize frames");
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

    // Input events + generation guard + AbortSignal check + wait + hover preserves drag mask + pointer.modifiers
    const ptrStart = mock.receivedPointers.length;
    const keyStart = mock.receivedKeys.length;
    assert.ok(jsonEvents.some((e) => e.type === "generation" && e.generation === 2), `expected resize generation broadcast, got ${JSON.stringify(jsonEvents)}`);
    await plugin.sendInput(
      device.id,
      [
        { type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" },
        { type: "pointer", action: "hover", x: 0.6, y: 0.5 },
        { type: "wait", durationMs: 10 },
        { type: "pointer", action: "up", x: 0.6, y: 0.5, button: "left" },
        { type: "pointer", action: "down", x: 0.4, y: 0.4, button: "left", modifiers: ["ctrl", "shift"] } as never,
        { type: "pointer", action: "up", x: 0.4, y: 0.4, button: "left" },
        { type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 120 },
        { type: "key", key: "Enter", action: "press" },
        { type: "clipboard", text: "hello-vnc", paste: false },
      ],
      parseGenerationId(2),
    );
    assert(plugin.manifest.features.includes(OSP_FEATURES.BINARY_INPUT));
    assert.equal(shot.generation, parseGenerationId(1));
    await session.handleBinaryInput!(encodeBinaryTextPacket("Hi"));
    await assert.rejects(() => plugin.sendInput(device.id, [{ type: "key", key: "a" }], parseGenerationId(99)), isStaleGeneration);
    const aborted = new AbortController();
    aborted.abort(new Error("timed out"));
    await assert.rejects(() => plugin.sendInput(device.id, [{ type: "key", key: "b" }], undefined, { signal: aborted.signal }));

    // Tools: send_shortcut & reconnect bumps generation
    const shortcutRes = await plugin.callTool(device.id, "vnc-remote-desktop", "send_shortcut", { args: { shortcut: "Ctrl+Shift+T" } });
    assert.equal(shortcutRes.ok, true);
    const reconRes = await plugin.callTool(device.id, "vnc-remote-desktop", "reconnect", { args: {} });
    assert.equal(reconRes.ok, true);
    await waitFor(() => jsonEvents.some((e) => e.type === "generation" && e.generation === 3), "reconnect generation broadcast");

    // Wait briefly for loopback socket flush
    await new Promise((r) => setTimeout(r, 80));
    const dragPtrs = mock.receivedPointers.slice(ptrStart);
    assert(dragPtrs.length >= 3);
    assert.equal(dragPtrs[0]?.mask, 1); // down
    assert.equal(dragPtrs[1]?.mask, 1); // hover preserved active drag mask!
    assert.equal(dragPtrs[2]?.mask, 0); // up
    const modKeys = mock.receivedKeys.slice(keyStart, keyStart + 4);
    assert.deepEqual(modKeys, [
      { down: true, keysym: 0xffe3 },
      { down: true, keysym: 0xffe1 },
      { down: false, keysym: 0xffe1 },
      { down: false, keysym: 0xffe3 },
    ]);
    assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0x48)); // 'H' from 0x01 TYPE_TEXT
    assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0x69)); // 'i' from 0x01 TYPE_TEXT
    assert(mock.receivedPointers.some((p) => p.mask === 1));
    assert(mock.receivedPointers.some((p) => p.mask === 1 << 4)); // scroll down btn 5
    assert(mock.receivedKeys.some((k) => k.down && k.keysym === 0xff0d)); // Enter
    assert(mock.receivedCutTexts.some((c) => c.text === "hello-vnc"));
    const pasteKeyStart = mock.receivedKeys.length;
    await plugin.sendInput(device.id, [{ type: "clipboard", text: "café", paste: true }]);
    await waitFor(() => mock.receivedKeys.length >= pasteKeyStart + 4, "clipboard paste keys");
    const cafeCut = mock.receivedCutTexts.find((c) => c.text === "café");
    assert.ok(cafeCut, "expected Latin-1 ClientCutText roundtrip");
    assert.deepEqual(mock.receivedKeys.slice(pasteKeyStart, pasteKeyStart + 2), [{ down: true, keysym: 0xffe3 }, { down: true, keysym: 0x76 }]);
    assert.ok((mock.receivedKeyTimes[pasteKeyStart] ?? 0) - cafeCut.atMs >= 15, "expected sync pause before Ctrl+V");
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
  });

  it("reconnects after RFB TCP drops, rejects pre-startup aborts, and ignores post-startup timeouts", async () => {
    await using cleanup = new AsyncDisposableStack();
    const password = "reconnectPw";
    const mock = await startMockRfbServer(password, await makeJpeg(32, 32, 20, 200, 60));
    cleanup.defer(() => mock.close());
    const { plugin } = await setupPlugin(cleanup, "asd-vnc-reconnect-");
    const device = await connectDevice(plugin, mock.port, password, { name: "Reconnect Desktop" });

    let sessionCount = 0;
    const stream = await plugin.openStream(device.id, {
      sendBinary: (frame) => {
        if (decodeFrameHeader(frame).kind === "session") sessionCount += 1;
      },
      sendJson: () => {},
      close: () => {},
    });
    await waitFor(() => sessionCount >= 1, "initial session");
    mock.dropActiveClient();
    await waitFor(() => sessionCount >= 2, "reconnected session");

    // Unknown binary keycode (Android TAB=61) must not emit X11 KeySym 61 ('=')
    await stream.handleBinaryInput!(Uint8Array.from([0x00, 0x00, 0x00, 0x00, 61]));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.receivedKeys.some((k) => k.keysym === 61), false);
    await stream.close();

    // Pre-startup abort closes sink with 1001 "aborted" instead of silent delete.
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled before open"));
    const preClosed: Array<{ code?: number; reason?: string }> = [];
    await assert.rejects(
      () => plugin.openStream(device.id, { sendBinary: () => {}, sendJson: () => {}, close: (code, reason) => preClosed.push({ code, reason }) }, { signal: preAborted.signal }),
      /cancelled before open/,
    );
    assert.deepEqual(preClosed, [{ code: 1001, reason: "aborted" }]);

    // Post-startup AbortSignal.timeout must NOT kill the live stream.
    const startupTimeout = AbortSignal.timeout(250);
    let frames = 0;
    let sinkClosed = false;
    const timedStream = await plugin.openStream(device.id, {
      sendBinary: () => { frames += 1; },
      sendJson: () => {},
      close: () => { sinkClosed = true; },
    }, { signal: startupTimeout });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(startupTimeout.aborted, true);
    assert.equal(sinkClosed, false);
    const before = frames;
    mock.pushFill(0, 0, 16, 16, 200, 100, 40);
    await waitFor(() => frames > before, "frames after startup timeout");
    assert.equal(sinkClosed, false);
    await timedStream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("negotiates ExtendedDesktopSize (-308) and handles auto + explicit SetDesktopSize (1280x720 -> 1920x1080 -> 2560x1440)", async () => {
    await using cleanup = new AsyncDisposableStack();
    const password = "resizePw";
    const mock = await startMockRfbServer(password, await makeJpeg(32, 32, 20, 60, 220), {
      initialWidth: 1280,
      initialHeight: 720,
      emitExtendedDesktopSize: true,
    });
    cleanup.defer(() => mock.close());
    const { plugin } = await setupPlugin(cleanup, "asd-vnc-resize-");
    const device = await connectDevice(plugin, mock.port, password, {
      name: "HD Desktop",
      preferredWidth: 1920,
      preferredHeight: 1080,
    });
    assert(device.capabilities.inputs.includes("resize"));

    const sessions: Array<{ width: number; height: number; isClientResize: boolean }> = [];
    const stream = await plugin.openStream(device.id, {
      sendBinary: (frame) => {
        const h = decodeFrameHeader(frame);
        if (h.kind === "session") sessions.push({ width: h.width, height: h.height, isClientResize: h.isClientResize });
      },
      sendJson: () => {},
      close: () => {},
    });

    // Auto-resize should transition 1280x720 -> 1920x1080 once and receive REFRESH tiles (no -308 livelock)
    await waitFor(() => sessions.some((s) => s.width === 1920 && s.height === 1080), "auto-resize session");
    assert.deepEqual(mock.receivedDesktopSizes[0], { w: 1920, h: 1080 });
    const shot1080 = await plugin.screenshot(device.id);
    assert.equal(shot1080.width, 1920);
    assert.equal(shot1080.height, 1080);
    const shotScaled = await plugin.screenshot(device.id, { maxEdge: 960, quality: 70 });
    assert.deepEqual([shotScaled.width, shotScaled.height], [960, 540]);
    assert(shotScaled.dataBase64.length < shot1080.dataBase64.length, "expected downscaled JPEG to be smaller");

    // Explicit OSP resize event transitions 1920x1080 -> 2560x1440 with isClientResize=true (ignoring reason=0 old-size echo)
    const countBefore = sessions.length;
    await plugin.sendInput(device.id, [{ type: "resize", width: 2560, height: 1440 }]);
    await waitFor(() => sessions.some((s) => s.width === 2560 && s.height === 1440), "client-resize session");
    assert.deepEqual(sessions.slice(countBefore), [{ width: 2560, height: 1440, isClientResize: true }]);
    assert.deepEqual(mock.receivedDesktopSizes[1], { w: 2560, h: 1440 });

    await stream.close();
    await plugin.deleteDevice!(device.id);
  });

  it("validates instance config and generation guards while isolating throwing sinks and hostile RFB handshakes", async () => {
    await using cleanup = new AsyncDisposableStack();
    const password = "auditPw";
    const mock = await startMockRfbServer(password, await makeJpeg(16, 16, 20, 120, 200));
    cleanup.defer(() => mock.close());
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
    const badPort = await listenServer(cleanup, badServer);
    const bannerServer = createServer((sock) => {
      sock.on("error", () => {});
      sock.write("SECRET_BAN1\n", "ascii");
    });
    const bannerPort = await listenServer(cleanup, bannerServer);
    const { plugin } = await setupPlugin(cleanup, "asd-vnc-hardening-");

    await assert.rejects(
      () => plugin.createDevice!({ name: "Bad Env", host: "127.0.0.1", port: mock.port, passwordEnv: "AWS_SECRET_ACCESS_KEY" }),
      (err: { errorCode?: string; status?: number }) => err.errorCode === "INVALID_INSTANCE_CONFIG" && err.status === 400,
    );
    const localDev = await connectDevice(plugin, mock.port, password, { name: "Local VNC" });
    const remoteDev = await connectDevice(plugin, 5900, undefined, { name: "Remote VNC", host: "vnc.example.org", passwordEnv: "MY_VNC_PASSWORD" });
    const bad = await connectDevice(plugin, badPort, undefined, { name: "Hostile Banner" });
    const badBanner = await connectDevice(plugin, bannerPort, undefined, { name: "Bad Banner" });
    assert.equal(localDev.transportScope, "local");
    assert.equal(remoteDev.transportScope, "network");

    // generation=0 is ignored; mismatched >=1 throws 409 STALE_TARGET_GENERATION on both sendInput and callTool.
    await plugin.sendInput(localDev.id, [{ type: "key", key: "a" }], parseGenerationId(0));
    await assert.rejects(
      () => plugin.callTool(localDev.id, "vnc-remote-desktop", "send_shortcut", { args: { shortcut: "Ctrl+c" }, expectedGeneration: parseGenerationId(99) }),
      isStaleGeneration,
    );
    await assert.rejects(
      () => plugin.callTool(localDev.id, "vnc-remote-desktop", "send_shortcut", { args: { shortcut: "Ctrl+c" }, generation: parseGenerationId(42) }),
      isStaleGeneration,
    );

    await assert.rejects(
      () => plugin.screenshot(badBanner.id),
      (err: Error) => err.message === "Invalid RFB version banner from server" && !err.message.includes("SECRET_BAN1"),
    );

    // Throwing viewer sink must be isolated from healthy viewers on the same device.
    let healthyFrames = 0;
    const badStream = await plugin.openStream(localDev.id, {
      sendBinary: () => { throw new Error("viewer crashed"); },
      sendJson: () => {},
      close: () => {},
    });
    const goodStream = await plugin.openStream(localDev.id, {
      sendBinary: () => { healthyFrames += 1; },
      sendJson: () => {},
      close: () => {},
    });
    await waitFor(() => healthyFrames > 0, "healthy viewer frame");
    await goodStream.close();
    await badStream.close();

    await assert.rejects(() => plugin.screenshot(bad.id), /exceeds limit/);
    const corruptDir = await mkdtemp(join(tmpdir(), "asd-vnc-corrupt-"));
    cleanup.defer(() => rm(corruptDir, { recursive: true, force: true }));
    await writeFile(join(corruptDir, "instances.json"), "{broken-json", "utf8");
    const warns: string[] = [];
    const recovered = await (await loadBuiltPlugin())({ dataDir: corruptDir, configDir: corruptDir, logger: { info: () => {}, warn: (m) => warns.push(m), error: () => {} } });
    cleanup.defer(() => recovered.stop());
    assert.deepEqual(await recovered.listDevices(), []);
    assert.ok(warns.some((m) => m.includes("instances.json")));
    await plugin.deleteDevice!(localDev.id);
    await plugin.deleteDevice!(remoteDev.id);
    await plugin.deleteDevice!(bad.id);
    await plugin.deleteDevice!(badBanner.id);
  });

  it("spawns .ts screenshot-worker, survives corrupt tiles, recovers via refresh, and supports workerPath/sharpImpl overrides", async () => {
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
    const builtWorkerPath = fileURLToPath(new URL("../dist/screenshot-worker.mjs", import.meta.url));
    const viaPath = new DirtyRectStream({ workerPath: builtWorkerPath, onFrame: () => {} });
    const viaSharp = new DirtyRectStream({ sharpImpl: sharp, onFrame: () => {} });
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

      // Accumulated dirty-rect tiles (>600) flush in batches without tripping TILE_LOG_OVERFLOW.
      for (let i = 0; i < 610; i++) {
        await stream.pushUpdate({
          isRefresh: false,
          rects: [{ kind: "fill", x: 0, y: 0, w: 4, h: 4, r: 200, g: 10, b: 10 }],
        });
      }
      const shot = await stream.captureScreenshot(80);
      assert.equal(refreshRequests, 1);
      assert.deepEqual([shot.width, shot.height], [32, 32]);
      const { data, info } = await sharp(Buffer.from(shot.data)).raw().toBuffer({ resolveWithObject: true });
      const corner = (2 * info.width + 2) * info.channels;
      const rightMid = (16 * info.width + 24) * info.channels;
      assert(data[corner]! > 160 && data[corner + 1]! < 80, "expected flushed red corner tile");
      assert(data[rightMid + 2]! > 160 && data[rightMid]! < 80, "expected preserved blue split frame");
      // Large isRefresh batch (>600 tiles) also flushes cleanly without overflowing.
      await stream.pushUpdate({
        isRefresh: true,
        rects: Array.from({ length: 610 }, (_, i) => ({
          kind: "fill" as const,
          x: i === 609 ? 0 : 28,
          y: i === 609 ? 0 : 28,
          w: i === 609 ? 32 : 4,
          h: i === 609 ? 32 : 4,
          r: 10,
          g: 180,
          b: 90,
        })),
      });
      const bigRefresh = await stream.captureScreenshot(80);
      const bigRaw = await sharp(Buffer.from(bigRefresh.data)).raw().toBuffer({ resolveWithObject: true });
      const bigCenter = (16 * bigRaw.info.width + 16) * bigRaw.info.channels;
      assert(bigRaw.data[bigCenter + 1]! > 140 && bigRaw.data[bigCenter]! < 60, "expected green large refresh frame");
      assert.equal(refreshRequests, 1);
      assert.deepEqual(workerErrors, []);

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
        rects: [
          { kind: "fill", x: 0, y: 0, w: 16, h: 4, r: 220, g: 20, b: 20 },
          { kind: "fill", x: 0, y: 4, w: 16, h: 4, r: 20, g: 220, b: 20 },
          { kind: "fill", x: 0, y: 8, w: 16, h: 8, r: 20, g: 20, b: 220 },
        ],
      });
      // Overlapping downward copy-rect (y=0..8 -> y=4..12) must preserve red@y=4..7 and green@y=8..11
      await viaSharp.pushUpdate({
        isRefresh: false,
        rects: [{ kind: "copy-rect", x: 0, y: 4, w: 16, h: 8, srcX: 0, srcY: 0 }],
      });
      const sharpShot = await viaSharp.captureScreenshot(95);
      assert.equal(viaSharp.hasActiveWorker, false);
      assert.equal(sharpShot.width, 16);
      const sharpRaw = await sharp(Buffer.from(sharpShot.data)).raw().toBuffer({ resolveWithObject: true });
      const row6 = (6 * sharpRaw.info.width + 8) * sharpRaw.info.channels;
      const row10 = (10 * sharpRaw.info.width + 8) * sharpRaw.info.channels;
      assert(sharpRaw.data[row6]! > 150 && sharpRaw.data[row6 + 1]! < 90, "expected downward copy-rect red band");
      assert(sharpRaw.data[row10 + 1]! > 150 && sharpRaw.data[row10]! < 90, "expected downward copy-rect green band");

      // RfbClient FBUR backpressure: waits for async onUpdate before sending next FBUR.
      const bpMock = await startMockRfbServer("bpPw", await makeJpeg(16, 16, 40, 80, 120));
      let releaseUpdate: (() => void) | null = null;
      const bpClient = new RfbClient({
        host: "127.0.0.1",
        port: bpMock.port,
        password: "bpPw",
        logger: silentLogger,
        onUpdate: () => new Promise<void>((r) => { releaseUpdate = r; }),
        onResize: () => {},
        onClose: () => {},
      });
      try {
        await bpClient.connect();
        await waitFor(() => releaseUpdate !== null, "first FBU received");
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(bpMock.fburCount, 1);
        releaseUpdate!();
        await waitFor(() => bpMock.fburCount >= 2, "next FBUR after onUpdate resolves");
      } finally {
        await bpClient.dispose();
        await bpMock.close();
      }

      const pluginFactory = createVncPlugin({ workerPath: builtWorkerPath, sharpImpl: sharp });
      assert.equal(typeof pluginFactory, "function");
    } finally {
      await stream.dispose();
      await viaPath.dispose();
      await viaSharp.dispose();
    }
  });
});
