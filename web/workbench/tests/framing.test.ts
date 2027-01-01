import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DIRTY_RECT_CODEC,
  VIDEO_FRAME_HEADER,
  encodeDirtyRectTilePacket,
  encodeFramePacket,
  encodeSessionPacket,
  enqueueDirtyTileBuffer,
  extractAvcCodecFromAnnexB,
  parseMediaPacket,
  prepareKeyChunkAnnexB,
  type DirtyRectPacket,
} from "../src/lib/framing.ts";
import {
  ActivePointerTracker,
  BINARY_INPUT,
  computeFitWindowSize,
  computeLetterboxRect,
  decodeBinaryTextPacket,
  encodeKeyPacket,
  encodeScrollPacket,
  encodeTextPacket,
  encodeTouchPacket,
  mapClientPointToNormalized,
  resolveStableViewportSize,
} from "../src/lib/input-codec.ts";

describe("OSP v1 framing & H.264 helpers", () => {
  it("distinguishes 0x30 dirty-rect from 0x20 keyframe via exact high-nibble switch", () => {
    const refreshTile = encodeDirtyRectTilePacket({
      ptsUs: 123_456,
      x: 10,
      y: 20,
      width: 320,
      height: 180,
      codec: DIRTY_RECT_CODEC.JPEG,
      isRefresh: true,
      isBatchEnd: false,
      data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    });
    const parsedRefresh = parseMediaPacket(refreshTile);
    assert.ok(parsedRefresh && parsedRefresh.kind === "dirty-rect");
    assert.equal(parsedRefresh.isRefresh, true);
    assert.equal(parsedRefresh.isBatchEnd, false);
    assert.equal(parsedRefresh.codec, DIRTY_RECT_CODEC.JPEG);
    assert.equal(parsedRefresh.x, 10);
    assert.equal(parsedRefresh.y, 20);
    assert.equal(parsedRefresh.width, 320);
    assert.equal(parsedRefresh.height, 180);
    assert.deepEqual(Array.from(parsedRefresh.tileData), [0xff, 0xd8, 0xff, 0xd9]);

    const keyframe = encodeFramePacket("keyframe", 999, new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]));
    const parsedKey = parseMediaPacket(keyframe);
    assert.ok(parsedKey && parsedKey.kind === "keyframe");
    assert.equal(parsedKey.ptsUs, 999);
  });

  it("round-trips copy-rect tile with BATCH_END and 53-bit safe PTS boundary", () => {
    const maxPts = VIDEO_FRAME_HEADER.PTS_SAFE_MAX;
    const copyPkt = encodeDirtyRectTilePacket({
      ptsUs: maxPts,
      x: 100,
      y: 50,
      width: 640,
      height: 360,
      codec: DIRTY_RECT_CODEC.COPY_RECT,
      srcX: 10,
      srcY: 20,
      isBatchEnd: true,
    });
    const parsed = parseMediaPacket(copyPkt);
    assert.ok(parsed && parsed.kind === "dirty-rect");
    assert.equal(parsed.ptsUs, maxPts);
    assert.equal(parsed.isRefresh, false);
    assert.equal(parsed.isBatchEnd, true);
    assert.equal(parsed.codec, DIRTY_RECT_CODEC.COPY_RECT);
    assert.equal(parsed.srcX, 10);
    assert.equal(parsed.srcY, 20);
  });

  it("round-trips session packet with isClientResize flag", () => {
    const pkt = encodeSessionPacket(1920, 1080, true);
    const parsed = parseMediaPacket(pkt);
    assert.deepEqual(parsed, {
      kind: "session",
      isClientResize: true,
      width: 1920,
      height: 1080,
    });
  });

  it("prepends cached SPS/PPS before IDR keyframe and extracts avc1 codec string", () => {
    const config = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x68, 0xee]);
    assert.equal(extractAvcCodecFromAnnexB(config), "avc1.640028");
    const idrOnly = new Uint8Array([0, 0, 1, 0x65, 0x88, 0x99]);
    const prep = prepareKeyChunkAnnexB(config, idrOnly);
    assert.equal(prep.hasIdr, true);
    assert.deepEqual(
      Array.from(prep.data),
      [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28, 0, 0, 0, 1, 0x68, 0xee, 0, 0, 0, 1, 0x65, 0x88, 0x99],
    );
  });

  it("preserves all tiles of a multi-tile REFRESH batch while dropping stale pre-refresh tiles", () => {
    const mkTile = (x: number, isRefresh: boolean, isBatchEnd: boolean): DirtyRectPacket => ({
      kind: "dirty-rect",
      ptsUs: 100 + x,
      isRefresh,
      isBatchEnd,
      x,
      y: 0,
      width: 100,
      height: 100,
      codec: DIRTY_RECT_CODEC.JPEG,
      tileData: new Uint8Array([x, x, x]),
    });
    const stalePrev = mkTile(1, false, true);
    const staleLoose = mkTile(2, false, false);
    const ref1 = mkTile(10, true, false);
    const ref2 = mkTile(20, true, false);
    const ref3 = mkTile(30, true, true);

    let q: DirtyRectPacket[] = [];
    let bytes = 0;
    for (const pkt of [stalePrev, staleLoose, ref1, ref2, ref3]) {
      const res = enqueueDirtyTileBuffer(q, bytes, pkt, 100, 1024);
      assert.equal(res.overflowed, false);
      q = res.queue;
      bytes = res.queueBytes;
    }
    assert.deepEqual(q.map((t) => t.x), [10, 20, 30]);
    assert.equal(bytes, 9);

    const singleRefresh = mkTile(99, true, true);
    const afterSingle = enqueueDirtyTileBuffer(q, bytes, singleRefresh, 100, 1024);
    assert.equal(afterSingle.overflowed, false);
    assert.deepEqual(afterSingle.queue.map((t) => t.x), [99]);
    assert.equal(afterSingle.queueBytes, 3);
  });

  it("encodes binary input packets and maps letterboxed pointer coordinates", () => {
    const touch = new DataView(encodeTouchPacket(BINARY_INPUT.TOUCH_ACTION_DOWN, 0.5, 1.0));
    assert.equal(touch.byteLength, 6);
    assert.equal(touch.getUint8(0), 0x02);
    assert.equal(touch.getUint8(1), 0);
    assert.equal(touch.getUint16(4, false), 65535);

    const scroll = new DataView(encodeScrollPacket(0.25, 0.75, -12, 120));
    assert.equal(scroll.byteLength, 14);
    assert.equal(scroll.getUint8(0), 0x03);
    assert.equal(scroll.getInt32(6, false), -12);
    assert.equal(scroll.getInt32(10, false), 120);

    const key = new DataView(encodeKeyPacket(66));
    assert.equal(key.byteLength, 5);
    assert.equal(key.getUint8(0), 0x00);
    assert.equal(key.getUint32(1, false), 66);

    const textBuf = new Uint8Array(encodeTextPacket("hello 你好"));
    const textView = new DataView(textBuf.buffer);
    assert.equal(textBuf[0], BINARY_INPUT.TYPE_TEXT);
    assert.equal(textView.getUint32(1, false), textBuf.byteLength - BINARY_INPUT.TEXT_HEADER_SIZE);
    assert.deepEqual(decodeBinaryTextPacket(textBuf), { text: "hello 你好" });

    const box = computeLetterboxRect(1000, 500, 500, 500);
    assert.deepEqual(box, { x: 250, y: 0, width: 500, height: 500 });
    const pt = mapClientPointToNormalized(500, 250, { left: 0, top: 0, width: 1000, height: 500 }, 500, 500);
    assert.deepEqual(pt, { nx: 0.5, ny: 0.5, inside: true });
    const bounds = { left: 0, top: 0, width: 1000, height: 500 };
    assert.deepEqual(
      mapClientPointToNormalized(750, 250, bounds, 2560, 1440),
      mapClientPointToNormalized(750, 250, bounds, 1920, 1080),
    );
    assert.deepEqual(
      resolveStableViewportSize({
        logicalWidth: 1920,
        logicalHeight: 1080,
        nativeWidth: 2560,
        nativeHeight: 1440,
        frameWidth: 2560,
        frameHeight: 1440,
      }),
      { width: 1920, height: 1080 },
    );
    assert.deepEqual(
      resolveStableViewportSize({ nativeWidth: 1080, nativeHeight: 2400, frameWidth: 720, frameHeight: 1280 }),
      { width: 1080, height: 2400 },
    );
    assert.deepEqual(resolveStableViewportSize({ frameWidth: 640, frameHeight: 480 }), { width: 640, height: 480 });
    assert.deepEqual(resolveStableViewportSize({}, { width: 9, height: 19.5 }), { width: 9, height: 19.5 });

    const tracker = new ActivePointerTracker();
    tracker.pointerDown(1, 0.2, 0.3);
    assert.equal(tracker.pointerMove(9, 0.5, 0.5), null);
    assert.equal(tracker.releaseAll().length, 1);
    assert.equal(tracker.releaseAll().length, 0);

    assert.deepEqual(computeFitWindowSize(300, 200), { width: 640, height: 360 });
    assert.deepEqual(computeFitWindowSize(1281, 723), { width: 1282, height: 724 });
    assert.deepEqual(computeFitWindowSize(5000, 3000), { width: 3840, height: 2160 });
  });
});
