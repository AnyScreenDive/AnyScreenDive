import assert from "node:assert/strict";
import test from "node:test";
import {
  BINARY_INPUT,
  DIRTY_RECT_CODEC,
  VIDEO_FRAME_HEADER,
  decodeBinaryKeyPacket,
  decodeBinaryScrollPacket,
  decodeBinaryTextPacket,
  decodeBinaryTouchPacket,
  decodeDirtyRectPayload,
  decodeFrameHeader,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTextPacket,
  encodeBinaryTouchPacket,
  encodeDirtyRectTilePacket,
  encodeFrameHeader,
  encodeFramePacket,
  encodeSessionPacket,
  parseH264SpsDimensions,
} from "../src/framing.ts";

test("session packet encodes dimensions and isClientResize flag", () => {
  const normal = encodeSessionPacket(1920, 1080);
  assert.equal(normal.byteLength, 12);
  assert.equal(normal[0], 0x80);
  assert.deepEqual(decodeFrameHeader(normal), {
    kind: "session",
    width: 1920,
    height: 1080,
    isClientResize: false,
    payloadSize: 0,
  });

  const resize = encodeSessionPacket(1080, 2400, true);
  assert.equal(resize[0], 0x81);
  assert.deepEqual(decodeFrameHeader(resize), {
    kind: "session",
    width: 1080,
    height: 2400,
    isClientResize: true,
    payloadSize: 0,
  });
});

test("exact nibble dispatch keeps 0x30 dirty-rect distinct from 0x20 keyframe", () => {
  const pts = 123_456_789;
  assert.deepEqual(decodeFrameHeader(encodeFrameHeader("config", pts, 24)), {
    kind: "config",
    ptsUs: pts,
    payloadSize: 24,
  });
  assert.deepEqual(decodeFrameHeader(encodeFrameHeader("keyframe", pts, 1024)), {
    kind: "keyframe",
    ptsUs: pts,
    payloadSize: 1024,
  });
  assert.deepEqual(decodeFrameHeader(encodeFrameHeader("delta", pts, 64)), {
    kind: "delta",
    ptsUs: pts,
    payloadSize: 64,
  });
  assert.deepEqual(decodeFrameHeader(encodeFrameHeader("jpeg", pts, 4096)), {
    kind: "jpeg",
    ptsUs: pts,
    payloadSize: 4096,
  });

  const dirty = encodeFrameHeader("dirty-rect", pts, 512, { refresh: true, batchEnd: true });
  assert.equal(dirty[0], 0x33);
  assert.deepEqual(decodeFrameHeader(dirty), {
    kind: "dirty-rect",
    ptsUs: pts,
    payloadSize: 512,
    isRefresh: true,
    isBatchEnd: true,
  });

  const unknown = new Uint8Array(12);
  unknown[0] = 0x50;
  assert.throws(() => decodeFrameHeader(unknown), RangeError);
});

test("53-bit PTS preserves max safe integer and masks overflow bits", () => {
  const maxHeader = encodeFrameHeader("keyframe", VIDEO_FRAME_HEADER.PTS_SAFE_MAX, 4);
  const decodedMax = decodeFrameHeader(maxHeader);
  assert.equal(decodedMax.kind, "keyframe");
  assert.equal(decodedMax.ptsUs, 0x001f_ffff_ffff_ffff);

  const overflowHeader = encodeFrameHeader("delta", 0x0020_0000_0000_002an, 4);
  const decodedOverflow = decodeFrameHeader(overflowHeader);
  assert.equal(decodedOverflow.kind, "delta");
  assert.equal(decodedOverflow.ptsUs, 0x2a);
});

test("payload size enforces 32 MiB ceiling on encode and decode", () => {
  const max = VIDEO_FRAME_HEADER.MAX_PAYLOAD_SIZE;
  assert.equal(decodeFrameHeader(encodeFrameHeader("jpeg", 1, max)).payloadSize, max);
  assert.throws(() => encodeFrameHeader("jpeg", 1, max + 1), RangeError);

  const bad = new Uint8Array(12);
  bad[0] = VIDEO_FRAME_HEADER.FLAG_JPEG;
  new DataView(bad.buffer).setUint32(8, max + 1, false);
  assert.throws(() => decodeFrameHeader(bad), RangeError);

  const pkt = encodeFramePacket("jpeg", 7, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(pkt.byteLength, 16);
});

test("dirty-rect tiles round-trip jpeg and copy-rect and forbid copy-rect in REFRESH", () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const pkt = encodeDirtyRectTilePacket({
    ptsUs: 42,
    x: 100,
    y: 200,
    width: 64,
    height: 32,
    codec: DIRTY_RECT_CODEC.JPEG,
    data: jpegBytes,
    isRefresh: true,
    isBatchEnd: false,
  });
  const header = decodeFrameHeader(pkt);
  assert.deepEqual(header, {
    kind: "dirty-rect",
    ptsUs: 42,
    payloadSize: 9 + jpegBytes.byteLength,
    isRefresh: true,
    isBatchEnd: false,
  });
  const tile = decodeDirtyRectPayload(pkt, 12, header.payloadSize);
  assert.equal(tile.codec, DIRTY_RECT_CODEC.JPEG);
  assert.equal(tile.x, 100);
  assert.equal(tile.y, 200);
  assert.equal(tile.width, 64);
  assert.equal(tile.height, 32);
  assert.deepEqual(tile.data, jpegBytes);

  const copyPkt = encodeDirtyRectTilePacket({
    ptsUs: 99,
    x: 16,
    y: 32,
    width: 128,
    height: 64,
    codec: DIRTY_RECT_CODEC.COPY_RECT,
    srcX: 8,
    srcY: 12,
    isBatchEnd: true,
  });
  const copyHdr = decodeFrameHeader(copyPkt);
  assert.equal(copyHdr.kind, "dirty-rect");
  assert.equal(copyHdr.isRefresh, false);
  assert.equal(copyHdr.isBatchEnd, true);
  assert.deepEqual(decodeDirtyRectPayload(copyPkt, 12, copyHdr.payloadSize), {
    x: 16,
    y: 32,
    width: 128,
    height: 64,
    codec: DIRTY_RECT_CODEC.COPY_RECT,
    srcX: 8,
    srcY: 12,
  });

  assert.throws(
    () =>
      encodeDirtyRectTilePacket({
        ptsUs: 100,
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        codec: DIRTY_RECT_CODEC.COPY_RECT,
        srcX: 1,
        srcY: 1,
        isRefresh: true,
      }),
    RangeError,
  );

  // Reject zero width/height and mismatched RAW_RGBA byteLength
  const zeroDim = encodeDirtyRectTilePacket({
    ptsUs: 101,
    x: 0,
    y: 0,
    width: 0,
    height: 10,
    codec: DIRTY_RECT_CODEC.JPEG,
    data: jpegBytes,
  });
  assert.throws(() => decodeDirtyRectPayload(zeroDim, 12, zeroDim.byteLength - 12), RangeError);

  const badRgba = encodeDirtyRectTilePacket({
    ptsUs: 102,
    x: 0,
    y: 0,
    width: 2,
    height: 2,
    codec: DIRTY_RECT_CODEC.RAW_RGBA,
    data: new Uint8Array(12), // expected 2*2*4 = 16
  });
  assert.throws(() => decodeDirtyRectPayload(badRgba, 12, badRgba.byteLength - 12), RangeError);

  const goodRgba = encodeDirtyRectTilePacket({
    ptsUs: 103,
    x: 0,
    y: 0,
    width: 2,
    height: 2,
    codec: DIRTY_RECT_CODEC.RAW_RGBA,
    data: new Uint8Array(16),
  });
  assert.equal(decodeDirtyRectPayload(goodRgba, 12, goodRgba.byteLength - 12).codec, DIRTY_RECT_CODEC.RAW_RGBA);
});

test("binary input packets round-trip touch (6B), scroll (14B), and key (5B)", () => {
  const touch = encodeBinaryTouchPacket(BINARY_INPUT.TOUCH_ACTION_MOVE, 0.5, 1.5);
  assert.equal(touch.byteLength, 6);
  const decodedTouch = decodeBinaryTouchPacket(touch);
  assert.ok(decodedTouch);
  assert.equal(decodedTouch.action, BINARY_INPUT.TOUCH_ACTION_MOVE);
  assert.ok(Math.abs(decodedTouch.nx - 0.5) < 0.0001);
  assert.equal(decodedTouch.ny, 1);
  assert.equal(decodeBinaryTouchPacket(new Uint8Array([0x02, 9, 0, 0, 0, 0])), null);

  const scroll = encodeBinaryScrollPacket(0.25, 0.75, -120, 480);
  assert.equal(scroll.byteLength, 14);
  const decodedScroll = decodeBinaryScrollPacket(scroll);
  assert.ok(decodedScroll);
  assert.ok(Math.abs(decodedScroll.nx - 0.25) < 0.0001);
  assert.ok(Math.abs(decodedScroll.ny - 0.75) < 0.0001);
  assert.equal(decodedScroll.deltaX, -120);
  assert.equal(decodedScroll.deltaY, 480);

  const key = encodeBinaryKeyPacket(66);
  assert.equal(key.byteLength, 5);
  assert.deepEqual(decodeBinaryKeyPacket(key), { keycode: 66 });
  assert.equal(decodeBinaryKeyPacket(new Uint8Array([0x01, 0, 0, 0, 1])), null);

  const textPkt = encodeBinaryTextPacket("hello 世界");
  assert.equal(textPkt[0], BINARY_INPUT.TYPE_TEXT);
  assert.deepEqual(decodeBinaryTextPacket(textPkt), { text: "hello 世界" });
  assert.equal(decodeBinaryTextPacket(textPkt.subarray(0, textPkt.byteLength - 1)), null);

  // Baseline 1280x720 Annex-B SPS (cropped from 1280x720 macroblocks)
  const sps = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f,
    0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00,
    0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03,
    0x20, 0xf1, 0x83, 0x2a,
  ]);
  assert.deepEqual(parseH264SpsDimensions(sps), { width: 1280, height: 720 });
});
