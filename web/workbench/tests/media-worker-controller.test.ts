import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { describe, it } from "node:test";
import {
  DIRTY_RECT_CODEC,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
} from "../src/lib/framing.ts";
import {
  createDirtyRectRenderer,
} from "../src/workers/dirty-rect-renderer.ts";
import {
  parseStreamTextMessage,
} from "../src/workers/media-worker-protocol.ts";
import {
  createMediaDecoderController,
  type MediaCanvasContextLike,
  type MediaCanvasLike,
  type MediaDecoderTier,
  type WorkerToMainMessage,
} from "../src/workers/media-worker.ts";

interface RecordedDraw {
  readonly args: readonly unknown[];
}

interface FakeCanvas extends MediaCanvasLike {
  readonly draws: RecordedDraw[];
  readonly clears: Array<[number, number, number, number]>;
  readonly putImages: Array<{ width: number; height: number; dx: number; dy: number }>;
  readonly blobCalls: number;
  readonly getContextCalls: number;
}

function makeFakeCanvas(opts: {
  withConvertToBlob?: boolean;
  blobTag?: string;
  onConvertToBlob?: (options?: ImageEncodeOptions) => void;
} = {}): FakeCanvas {
  const draws: RecordedDraw[] = [];
  const clears: Array<[number, number, number, number]> = [];
  const putImages: Array<{ width: number; height: number; dx: number; dy: number }> = [];
  let blobCalls = 0;
  let getContextCalls = 0;

  const ctx: MediaCanvasContextLike = {
    drawImage(...args: readonly unknown[]) {
      draws.push({ args });
    },
    clearRect(x: number, y: number, w: number, h: number) {
      clears.push([x, y, w, h]);
    },
    putImageData(imageData: ImageData, dx: number, dy: number) {
      putImages.push({ width: imageData.width, height: imageData.height, dx, dy });
    },
  };

  const canvas: FakeCanvas = {
    width: 0,
    height: 0,
    draws,
    clears,
    putImages,
    get blobCalls() {
      return blobCalls;
    },
    get getContextCalls() {
      return getContextCalls;
    },
    getContext() {
      getContextCalls += 1;
      return ctx;
    },
    ...(opts.withConvertToBlob
      ? {
          async convertToBlob(options?: ImageEncodeOptions) {
            blobCalls += 1;
            opts.onConvertToBlob?.(options);
            return new Blob([opts.blobTag ?? "frame"], { type: options?.type ?? "image/jpeg" });
          },
        }
      : {}),
  };
  return canvas;
}

function makeFakeImageData(data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number): ImageData {
  return { data, width, height, colorSpace: "srgb" } as ImageData;
}

function makeFakeBitmap(width: number, height: number): ImageBitmap {
  return { width, height, close() {} } as ImageBitmap;
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

describe("createMediaDecoderController", () => {
  it("initializes viewport backing size from cssWidth/cssHeight/dpr and handles resize", () => {
    const messages: WorkerToMainMessage[] = [];
    const display = makeFakeCanvas({ withConvertToBlob: true, blobTag: "display" });
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: true,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(100, 100),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({
      type: "init",
      canvas: display,
      cssWidth: 400,
      cssHeight: 300,
      dpr: 2,
    });

    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    assert.equal(controller.getTelemetry().renderPath, "offscreen");
    assert.equal(controller.getTelemetry().tier, "webcodecs-hw");
    assert.deepEqual(messages[0], {
      type: "tier",
      tier: "webcodecs-hw",
      insecureContext: false,
      reason: null,
    });

    controller.handleMessage({ type: "resize", cssWidth: 500, cssHeight: 250, dpr: 1.5 });
    assert.equal(display.width, 750);
    assert.equal(display.height, 375);
    assert.equal(controller.getTelemetry().width, 0);
    assert.equal(controller.getTelemetry().height, 0);

    controller.dispose();
  });

  it("keeps viewport backing fixed across session/frame dimension changes and reports session dims", async () => {
    const messages: WorkerToMainMessage[] = [];
    const display = makeFakeCanvas();
    const bitmapSizes: Array<[number, number]> = [
      [2560, 1440],
      [1920, 1080],
    ];
    let bitmapIndex = 0;
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => {
        const [w, h] = bitmapSizes[Math.min(bitmapIndex, bitmapSizes.length - 1)]!;
        bitmapIndex += 1;
        return makeFakeBitmap(w, h);
      },
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display, cssWidth: 400, cssHeight: 300, dpr: 2 });
    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    const ctxCallsAfterInit = display.getContextCalls;
    assert.equal(ctxCallsAfterInit, 1);

    controller.onBinaryMessage(encodeSessionPacket(2560, 1440, false));
    controller.onBinaryMessage(encodeSessionPacket(1920, 1080, false));
    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    assert.equal(display.getContextCalls, ctxCallsAfterInit);

    controller.onBinaryMessage(encodeFramePacket("jpeg", 1000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    await flushMicrotasks(8);
    controller.onBinaryMessage(encodeFramePacket("jpeg", 2000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    await flushMicrotasks(8);
    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    assert.equal(display.getContextCalls, ctxCallsAfterInit);
    assert.equal(display.clears.length, 0);
    assert.equal(display.draws.length, 2);
    assert.equal(controller.getTelemetry().width, 1920);
    assert.equal(controller.getTelemetry().height, 1080);
    assert.ok(messages.some((m) => m.type === "telemetry"));
    controller.dispose();
  });

  it("waits for viewport resize instead of rebuilding canvas from session dims when viewport size is unknown", () => {
    const display = makeFakeCanvas();
    const controller = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(16, 16),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display });
    assert.equal(display.width, 0);
    assert.equal(display.height, 0);
    const ctxCalls = display.getContextCalls;
    controller.onBinaryMessage(encodeSessionPacket(2560, 1440, false));
    controller.onBinaryMessage(encodeSessionPacket(1920, 1080, false));
    assert.equal(display.width, 0);
    assert.equal(display.height, 0);
    assert.equal(display.getContextCalls, ctxCalls);

    controller.handleMessage({ type: "resize", cssWidth: 400, cssHeight: 300, dpr: 2 });
    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    controller.dispose();
  });

  it("switches preferred codec and sends request_keyframe when returning to h264 while connected", () => {
    const messages: WorkerToMainMessage[] = [];
    const controls: string[] = [];
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: true,
      sendControl: (txt) => controls.push(txt),
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(10, 10),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: makeFakeCanvas() });
    controller.setConnected(true);
    controller.handleMessage({ type: "setCodec", codec: "jpeg" });
    assert.equal(controller.getTelemetry().tier, "jpeg");
    assert.equal(controller.getTelemetry().fallbackReason, "preferred_codec");

    controller.handleMessage({ type: "setCodec", codec: "dirty-rect" });
    assert.equal(controller.getTelemetry().tier, "dirty-rect");
    assert.equal(controller.getTelemetry().fallbackReason, null);

    controller.handleMessage({ type: "setCodec", codec: "h264" });
    assert.equal(controller.getTelemetry().tier, "webcodecs-hw");
    assert.equal(controller.getTelemetry().fallbackReason, null);
    assert.equal(controls.length, 1);
    assert.deepEqual(JSON.parse(controls[0]!), { type: "request_keyframe" });

    controller.dispose();
  });

  it("falls back to jpeg on h264 when insecure or WebCodecs is unavailable", () => {
    const messages: WorkerToMainMessage[] = [];
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: false,
      hasWebCodecs: true,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(10, 10),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init" });
    assert.equal(controller.getTelemetry().tier, "jpeg");
    assert.equal(controller.getTelemetry().insecureContext, true);
    assert.equal(controller.getTelemetry().fallbackReason, "insecure_context");

    controller.handleMessage({ type: "setCodec", codec: "h264" });
    assert.equal(controller.getTelemetry().tier, "jpeg");
    assert.equal(controller.getTelemetry().fallbackReason, "insecure_context");

    controller.dispose();
  });

  it("renders dirty-rect RAW_RGBA tiles, redraws on resize, and uses backing canvas for screenshots", async () => {
    const messages: WorkerToMainMessage[] = [];
    const display = makeFakeCanvas({ withConvertToBlob: true, blobTag: "display" });
    const createdBackings: FakeCanvas[] = [];
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => {
        const c = makeFakeCanvas({ withConvertToBlob: true, blobTag: "backing" });
        createdBackings.push(c);
        return c;
      },
      createImageBitmap: async () => makeFakeBitmap(16, 16),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display, cssWidth: 320, cssHeight: 180, dpr: 1 });
    const rgba = new Uint8Array(4 * 2 * 4).fill(255);
    const tilePkt = encodeDirtyRectTilePacket({
      ptsUs: 1000,
      x: 0,
      y: 0,
      width: 4,
      height: 2,
      codec: DIRTY_RECT_CODEC.RAW_RGBA,
      isRefresh: true,
      isBatchEnd: true,
      data: rgba,
    });

    controller.onBinaryMessage(tilePkt);
    await flushMicrotasks();

    const backing = createdBackings[0]!;
    assert.equal(controller.getTelemetry().tier, "dirty-rect");
    assert.equal(controller.getTelemetry().dirtyRectTiles, 1);
    assert.equal(controller.getTelemetry().decodedFrames, 1);
    assert.equal(controller.getTelemetry().width, 4);
    assert.equal(controller.getTelemetry().height, 2);
    assert.equal(backing.putImages.length, 1);
    assert.equal(display.draws.length, 1);

    controller.handleMessage({ type: "resize", cssWidth: 640, cssHeight: 360, dpr: 2 });
    assert.equal(display.width, 1280);
    assert.equal(display.height, 720);
    assert.equal(display.draws.length, 2);

    controller.handleMessage({ type: "screenshot", requestId: "shot-1" });
    await flushMicrotasks();
    assert.equal(backing.blobCalls, 1);
    assert.equal(display.blobCalls, 0);
    const shotMsg = messages.find((m) => m.type === "screenshotResult");
    assert.ok(shotMsg && shotMsg.type === "screenshotResult");
    assert.equal(shotMsg.requestId, "shot-1");
    assert.ok(shotMsg.blob);
    assert.equal(await shotMsg.blob.text(), "backing");

    const sessionPkt = encodeSessionPacket(800, 600, true);
    controller.onBinaryMessage(sessionPkt);
    assert.equal(controller.getTelemetry().width, 800);
    assert.equal(controller.getTelemetry().height, 600);
    assert.equal(backing.clears.length, 1);

    controller.dispose();
  });

  it("clears idle fps timer and resets fps on setConnected(false) and stops emitting after dispose", async () => {
    const messages: WorkerToMainMessage[] = [];
    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(8, 8),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: makeFakeCanvas() });
    controller.setConnected(true);
    assert.equal(controller.getTelemetry().connected, true);

    const tilePkt = encodeDirtyRectTilePacket({
      ptsUs: 2000,
      x: 0,
      y: 0,
      width: 2,
      height: 2,
      codec: DIRTY_RECT_CODEC.RAW_RGBA,
      isRefresh: true,
      isBatchEnd: true,
      data: new Uint8Array(2 * 2 * 4),
    });
    controller.onBinaryMessage(tilePkt);
    await flushMicrotasks();

    controller.setConnected(false);
    const snap = controller.getTelemetry();
    assert.equal(snap.connected, false);
    assert.equal(snap.fps, 0);
    const lastTelemetry = [...messages].reverse().find((m) => m.type === "telemetry");
    assert.ok(lastTelemetry && lastTelemetry.type === "telemetry");
    assert.equal(lastTelemetry.telemetry.connected, false);
    assert.equal(lastTelemetry.telemetry.fps, 0);

    const countBeforeDispose = messages.length;
    controller.dispose();
    controller.setConnected(true);
    controller.onBinaryMessage(tilePkt);
    controller.handleMessage({ type: "setCodec", codec: "jpeg" });
    await flushMicrotasks();
    assert.equal(messages.length, countBeforeDispose);
  });

  it("preserves lastIDR when a non-IDR keyframe arrives and normalizes P-frame start codes", async () => {
    const decoded: Array<{ type: string; timestamp: number; data: Uint8Array }> = [];
    const origVideoDecoder = (globalThis as Record<string, unknown>).VideoDecoder;
    const origChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk;

    class TestEncodedVideoChunk {
      readonly type: string;
      readonly timestamp: number;
      readonly data: Uint8Array;
      constructor(init: { type: string; timestamp: number; data: BufferSource }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data =
          init.data instanceof Uint8Array
            ? new Uint8Array(init.data)
            : new Uint8Array(init.data as ArrayBuffer);
      }
    }

    class TestVideoDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      state = "unconfigured";
      configure() {
        this.state = "configured";
      }
      decode(chunk: TestEncodedVideoChunk) {
        decoded.push({ type: chunk.type, timestamp: chunk.timestamp, data: chunk.data });
      }
      close() {
        this.state = "closed";
      }
    }

    (globalThis as Record<string, unknown>).EncodedVideoChunk = TestEncodedVideoChunk;
    (globalThis as Record<string, unknown>).VideoDecoder = TestVideoDecoder;

    try {
      const controller = createMediaDecoderController({
        postMessage: () => {},
        isSecureContext: true,
        hasWebCodecs: true,
        createCanvas: () => makeFakeCanvas(),
        createImageBitmap: async () => makeFakeBitmap(16, 16),
        createImageData: makeFakeImageData,
      });
      controller.handleMessage({ type: "init", canvas: makeFakeCanvas() });

      const sps1 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e]);
      const pps1 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80]);
      const cfg1 = new Uint8Array([...sps1, ...pps1]);
      controller.onBinaryMessage(encodeFramePacket("config", 0, cfg1));
      await flushMicrotasks(8);

      // Valid IDR keyframe establishes lastIDR.
      const idr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa, 0xbb]);
      controller.onBinaryMessage(encodeFramePacket("keyframe", 1000, idr));
      assert.equal(decoded.length, 1);
      assert.equal(decoded[0]?.type, "key");
      assert.equal(decoded[0]?.timestamp, 1000);

      // Non-IDR packet marked keyframe must NOT overwrite lastIDR or decode as keyframe.
      const nonIdr = new Uint8Array([0x00, 0x00, 0x01, 0x41, 0x11, 0x22]);
      controller.onBinaryMessage(encodeFramePacket("keyframe", 2000, nonIdr));
      assert.equal(decoded.length, 1);

      // Delta frame with 3-byte start code must be normalized to 4-byte Annex B start code.
      const pFrame3B = new Uint8Array([0x00, 0x00, 0x01, 0x41, 0x99, 0x88]);
      controller.onBinaryMessage(encodeFramePacket("delta", 3000, pFrame3B));
      assert.equal(decoded.length, 2);
      assert.equal(decoded[1]?.type, "delta");
      assert.deepEqual(Array.from(decoded[1]!.data), [0x00, 0x00, 0x00, 0x01, 0x41, 0x99, 0x88]);

      // In-band SPS/PPS change on a non-IDR keyframe must replay the saved IDR (timestamp 1000), not 4000.
      const nonIdrWithNewConfig = new Uint8Array([
        0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1f,
        0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80,
        0x00, 0x00, 0x01, 0x41, 0x33, 0x44,
      ]);
      controller.onBinaryMessage(encodeFramePacket("keyframe", 4000, nonIdrWithNewConfig));
      await flushMicrotasks(8);
      assert.equal(decoded.length, 3);
      assert.equal(decoded[2]?.type, "key");
      assert.equal(decoded[2]?.timestamp, 1000);
      assert.ok(decoded[2]!.data.includes(0x65));

      controller.dispose();
    } finally {
      if (origVideoDecoder === undefined) delete (globalThis as Record<string, unknown>).VideoDecoder;
      else (globalThis as Record<string, unknown>).VideoDecoder = origVideoDecoder;
      if (origChunk === undefined) delete (globalThis as Record<string, unknown>).EncodedVideoChunk;
      else (globalThis as Record<string, unknown>).EncodedVideoChunk = origChunk;
    }
  });

  it("supports canvasSizingMode frame, screenshotMimeType, and onModeSwitch", async () => {
    const modeSwitches: Array<{ tier: MediaDecoderTier; reason: string | null }> = [];
    const blobOptions: Array<ImageEncodeOptions | undefined> = [];
    const display = makeFakeCanvas({
      withConvertToBlob: true,
      blobTag: "frame-display",
      onConvertToBlob: (opts) => blobOptions.push(opts),
    });

    const controller = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: false,
      canvasSizingMode: "frame",
      screenshotMimeType: "image/png",
      onModeSwitch: (tier, reason) => modeSwitches.push({ tier, reason }),
      createCanvas: () => makeFakeCanvas({
        withConvertToBlob: true,
        blobTag: "frame-backing",
        onConvertToBlob: (opts) => blobOptions.push(opts),
      }),
      createImageBitmap: async () => makeFakeBitmap(8, 6),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display, cssWidth: 640, cssHeight: 480, dpr: 2 });
    assert.equal(display.width, 0);
    assert.equal(display.height, 0);
    assert.deepEqual(modeSwitches, [{ tier: "jpeg", reason: "videodecoder_unavailable" }]);

    controller.onBinaryMessage(
      encodeDirtyRectTilePacket({
        ptsUs: 5000,
        x: 0,
        y: 0,
        width: 8,
        height: 6,
        codec: DIRTY_RECT_CODEC.RAW_RGBA,
        isRefresh: true,
        isBatchEnd: true,
        data: new Uint8Array(8 * 6 * 4),
      }),
    );
    await flushMicrotasks();
    assert.equal(display.width, 8);
    assert.equal(display.height, 6);
    assert.deepEqual(modeSwitches, [
      { tier: "jpeg", reason: "videodecoder_unavailable" },
      { tier: "dirty-rect", reason: null },
    ]);

    controller.handleMessage({ type: "resize", cssWidth: 1024, cssHeight: 768, dpr: 2 });
    assert.equal(display.width, 8);
    assert.equal(display.height, 6);

    controller.handleMessage({ type: "screenshot", requestId: "png-shot" });
    await flushMicrotasks();
    assert.deepEqual(blobOptions, [{ type: "image/png" }]);

    controller.dispose();
  });

  it("does not report decodedFrames before a frame is painted and redraws the cached frame after resize", async () => {
    const display = makeFakeCanvas({ withConvertToBlob: true, blobTag: "display" });
    const cacheCanvases: FakeCanvas[] = [];
    const controller = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => {
        const c = makeFakeCanvas();
        cacheCanvases.push(c);
        return c;
      },
      createImageBitmap: async () => makeFakeBitmap(100, 100),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display });
    controller.setConnected(true);
    controller.onBinaryMessage(encodeFramePacket("jpeg", 1000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    await flushMicrotasks(8);
    assert.equal(display.draws.length, 0);
    assert.equal(controller.getTelemetry().decodedFrames, 0, "unpainted frame must not count as decoded");

    controller.handleMessage({ type: "resize", cssWidth: 400, cssHeight: 300, dpr: 2 });
    assert.equal(display.width, 800);
    assert.equal(display.height, 600);
    assert.equal(display.draws.length, 1);
    assert.equal(controller.getTelemetry().decodedFrames, 1);
    assert.equal(controller.getTelemetry().width, 100);
    assert.equal(controller.getTelemetry().height, 100);
    assert.ok(cacheCanvases.length >= 1);
    controller.dispose();
  });

  it("redraws the last decoded JPEG frame when canvas backing size changes", async () => {
    const display = makeFakeCanvas({ withConvertToBlob: true, blobTag: "display" });
    const frameCanvases: FakeCanvas[] = [];
    const controller = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => {
        const c = makeFakeCanvas();
        frameCanvases.push(c);
        return c;
      },
      createImageBitmap: async () => makeFakeBitmap(160, 90),
      createImageData: makeFakeImageData,
    });

    controller.handleMessage({ type: "init", canvas: display, cssWidth: 400, cssHeight: 300, dpr: 1 });
    controller.setConnected(true);
    controller.onBinaryMessage(encodeFramePacket("jpeg", 1000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    await flushMicrotasks(8);
    assert.equal(display.draws.length, 1);
    assert.equal(controller.getTelemetry().decodedFrames, 1);
    const frameCache = frameCanvases[0]!;
    assert.equal(frameCache.width, 160);
    assert.equal(frameCache.height, 90);
    assert.equal(frameCache.draws.length, 1);

    controller.handleMessage({ type: "resize", cssWidth: 640, cssHeight: 360, dpr: 1 });
    assert.equal(display.width, 640);
    assert.equal(display.height, 360);
    assert.equal(display.draws.length, 2);
    assert.equal(display.draws[1]?.args[0], frameCache);
    assert.equal(controller.getTelemetry().decodedFrames, 1, "resize redraw must not inflate decoded frame count");
    controller.dispose();
  });

  it("stops reconnecting on normal WebSocket close (1000) when stopReconnectOnNormalClose is true", async () => {
    let connections = 0;
    const sockets = new Set<import("node:stream").Duplex>();
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      connections += 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("end", () => socket.destroy());
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      setTimeout(() => {
        // RFC 6455 masked-free server close frame with code 1000 (normal closure).
        socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
        socket.end();
      }, 25);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const controller = createMediaDecoderController({
      postMessage: () => {},
      isSecureContext: true,
      hasWebCodecs: false,
      stopReconnectOnNormalClose: true,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(4, 4),
      createImageData: makeFakeImageData,
    });

    try {
      controller.handleMessage({
        type: "connect",
        wsUrl: `ws://127.0.0.1:${address.port}/ws/stream/test/dev`,
      });
      // Wait past minReconnectionDelay (500ms) to confirm no reconnect happens after code 1000.
      await new Promise((resolve) => setTimeout(resolve, 750));
      assert.equal(connections, 1);
      assert.equal(controller.getTelemetry().connected, false);
    } finally {
      controller.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("dirty-rect renderer preserves previous pixels across non-client resize without clearing", async () => {
    const created: FakeCanvas[] = [];
    let size = { width: 0, height: 0 };
    const renderer = createDirtyRectRenderer({
      isDisposed: () => false,
      isDirtyTierActive: () => true,
      getSize: () => size,
      setSize: (w, h) => {
        size = { width: w, height: h };
      },
      onFlush: async () => {},
      onError: (msg) => {
        throw new Error(msg);
      },
      sendControl: () => {},
      createCanvas: () => {
        const c = makeFakeCanvas();
        created.push(c);
        return c;
      },
      createImageBitmap: async () => makeFakeBitmap(4, 2),
      createImageData: makeFakeImageData,
    });

    const initialPkt = {
      kind: "dirty-rect" as const,
      ptsUs: 1000,
      isRefresh: true,
      isBatchEnd: true,
      x: 0,
      y: 0,
      width: 4,
      height: 2,
      codec: DIRTY_RECT_CODEC.RAW_RGBA,
      tileData: new Uint8Array(4 * 2 * 4).fill(128),
    };
    renderer.enqueue(initialPkt);
    await renderer.drain();
    assert.equal(created.length, 1);
    const backing = created[0]!;
    assert.equal(backing.width, 4);
    assert.equal(backing.height, 2);
    assert.equal(backing.clears.length, 0);

    // Expanding tile must snapshot existing 4x2 pixels and restore them after resizing to 8x6.
    const expandPkt = {
      kind: "dirty-rect" as const,
      ptsUs: 2000,
      isRefresh: false,
      isBatchEnd: true,
      x: 4,
      y: 4,
      width: 4,
      height: 2,
      codec: DIRTY_RECT_CODEC.RAW_RGBA,
      tileData: new Uint8Array(4 * 2 * 4).fill(200),
    };
    renderer.enqueue(expandPkt);
    await renderer.drain();
    assert.equal(created.length, 2, "Expected scratch snapshot canvas on resize");
    const snapshotCanvas = created[1]!;
    assert.equal(snapshotCanvas.width, 4);
    assert.equal(snapshotCanvas.height, 2);
    assert.deepEqual(snapshotCanvas.draws[0]?.args, [backing, 0, 0, 4, 2]);
    assert.equal(backing.width, 8);
    assert.equal(backing.height, 6);
    assert.deepEqual(backing.draws[0]?.args, [snapshotCanvas, 0, 0, 4, 2]);
    assert.equal(backing.clears.length, 0);

    // Non-client session resize also preserves pixels without clearing.
    renderer.handleSessionResize(10, 8, false);
    assert.equal(created.length, 3);
    const sessionSnapshot = created[2]!;
    assert.equal(sessionSnapshot.width, 8);
    assert.equal(sessionSnapshot.height, 6);
    assert.deepEqual(sessionSnapshot.draws[0]?.args, [backing, 0, 0, 8, 6]);
    assert.deepEqual(backing.draws[1]?.args, [sessionSnapshot, 0, 0, 8, 6]);
    assert.equal(backing.clears.length, 0);

    renderer.dispose();
  });

  it("dirty-rect renderer requests keyframe once per corrupt bitmap batch without tearing down stream", async () => {
    const controls: string[] = [];
    const errors: string[] = [];
    let shouldFail = true;
    let size = { width: 0, height: 0 };
    const renderer = createDirtyRectRenderer({
      isDisposed: () => false,
      isDirtyTierActive: () => true,
      getSize: () => size,
      setSize: (w, h) => {
        size = { width: w, height: h };
      },
      onFlush: async () => {},
      onError: (msg) => errors.push(msg),
      sendControl: (txt) => controls.push(txt),
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => {
        if (shouldFail) throw new Error("Invalid JPEG payload");
        return makeFakeBitmap(4, 4);
      },
      createImageData: makeFakeImageData,
    });

    const corruptTile = (x: number, isBatchEnd: boolean) => ({
      kind: "dirty-rect" as const,
      ptsUs: 1000,
      isRefresh: false,
      isBatchEnd,
      x,
      y: 0,
      width: 4,
      height: 4,
      codec: DIRTY_RECT_CODEC.JPEG,
      tileData: new Uint8Array([0xff, 0xd8, 0x00]),
    });

    renderer.enqueue(corruptTile(0, false));
    renderer.enqueue(corruptTile(4, true));
    await renderer.drain();
    assert.equal(controls.length, 1, "Multiple corrupt tiles in one batch must emit one request_keyframe");
    assert.deepEqual(JSON.parse(controls[0]!), { type: "request_keyframe" });
    assert.equal(errors.length, 0, "Recoverable corrupt tile must not emit fatal error");
    assert.equal(renderer.getTileCount(), 0);

    // Immediate second corrupt batch within cooldown is suppressed against spam.
    renderer.enqueue(corruptTile(0, true));
    await renderer.drain();
    assert.equal(controls.length, 1);

    // Recovery after a valid bitmap resets the cooldown so a later corrupt batch can request again.
    shouldFail = false;
    renderer.enqueue(corruptTile(0, true));
    await renderer.drain();
    assert.equal(renderer.getTileCount(), 1);

    shouldFail = true;
    renderer.enqueue(corruptTile(0, true));
    await renderer.drain();
    assert.equal(controls.length, 2);

    renderer.dispose();
  });

  it("parseStreamTextMessage classifies SCREEN_CAPTURE_EMPTY as protected_screen even when recoverable", () => {
    const parsed = parseStreamTextMessage(
      JSON.stringify({
        type: "error",
        errorCode: "SCREEN_CAPTURE_EMPTY",
        message: "capture blocked",
        recoverable: true,
      }),
    );
    assert.deepEqual(parsed, { kind: "protected_screen", message: "capture blocked" });

    assert.equal(
      parseStreamTextMessage(JSON.stringify({ type: "error", errorCode: "OTHER", message: "temp", recoverable: true })),
      null,
    );
    assert.deepEqual(
      parseStreamTextMessage(JSON.stringify({ type: "error", message: "fatal stream error", recoverable: false })),
      { kind: "error", message: "fatal stream error" },
    );
  });

  it("emits protected_screen streamStatus over loopback WS on SCREEN_CAPTURE_EMPTY and clears on next frame", async () => {
    const sockets = new Set<import("node:stream").Duplex>();
    const messages: WorkerToMainMessage[] = [];
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("end", () => socket.destroy());
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const sendTextFrame = (text: string) => {
        const body = Buffer.from(text, "utf8");
        const header = Buffer.from([0x81, body.length]);
        socket.write(Buffer.concat([header, body]));
      };
      setTimeout(() => {
        sendTextFrame(
          JSON.stringify({
            type: "error",
            errorCode: "SCREEN_CAPTURE_EMPTY",
            message: "FLAG_SECURE active",
            recoverable: true,
          }),
        );
      }, 20);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const controller = createMediaDecoderController({
      postMessage: (msg) => messages.push(msg),
      isSecureContext: true,
      hasWebCodecs: false,
      createCanvas: () => makeFakeCanvas(),
      createImageBitmap: async () => makeFakeBitmap(8, 8),
      createImageData: makeFakeImageData,
    });
    try {
      controller.handleMessage({ type: "init", canvas: makeFakeCanvas(), cssWidth: 320, cssHeight: 180, dpr: 1 });
      controller.handleMessage({ type: "connect", wsUrl: `ws://127.0.0.1:${address.port}/ws/stream/test/dev` });
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(controller.getTelemetry().streamStatus, "protected_screen");
      assert.ok(messages.some((m) => m.type === "streamStatus" && m.status === "protected_screen"));

      controller.onBinaryMessage(encodeFramePacket("jpeg", 1000, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
      await flushMicrotasks(8);
      assert.equal(controller.getTelemetry().streamStatus, null);
      assert.equal(messages.filter((m) => m.type === "streamStatus").at(-1)?.status, null);
    } finally {
      controller.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
