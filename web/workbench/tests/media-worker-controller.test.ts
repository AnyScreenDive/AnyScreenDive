import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DIRTY_RECT_CODEC,
  encodeDirtyRectTilePacket,
  encodeSessionPacket,
} from "../src/lib/framing.ts";
import {
  createMediaDecoderController,
  type MediaCanvasContextLike,
  type MediaCanvasLike,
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
}

function makeFakeCanvas(opts: { withConvertToBlob?: boolean; blobTag?: string } = {}): FakeCanvas {
  const draws: RecordedDraw[] = [];
  const clears: Array<[number, number, number, number]> = [];
  const putImages: Array<{ width: number; height: number; dx: number; dy: number }> = [];
  let blobCalls = 0;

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
    getContext() {
      return ctx;
    },
    ...(opts.withConvertToBlob
      ? {
          async convertToBlob() {
            blobCalls += 1;
            return new Blob([opts.blobTag ?? "frame"], { type: "image/jpeg" });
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
});
