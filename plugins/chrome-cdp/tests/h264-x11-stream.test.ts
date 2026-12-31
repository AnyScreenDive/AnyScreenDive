import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeFrameHeader, VIDEO_FRAME_HEADER } from "@anyscreendive/protocol";
import {
  AnnexBFrameAssembler,
  buildFfmpegX11H264Args,
  computeXvfbScreenSize,
  normalizeEvenSize,
} from "../src/h264-x11-stream.ts";

// Real 1920x1080 Constrained Baseline SPS captured from ffmpeg libx264 on Xvfb.
const SAMPLE_SPS_HEX = "6742c02ad900780227e59b8101010140000003004000001e03c60ca8";
const SAMPLE_PPS_HEX = "68ce0fc8";

function nalu(hex: string, scLen: 3 | 4 = 4): Uint8Array {
  const body = Buffer.from(hex, "hex");
  const sc = scLen === 4 ? [0, 0, 0, 1] : [0, 0, 1];
  return Uint8Array.from([...sc, ...body]);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

describe("x11 h264 Annex-B assembler and ffmpeg args", () => {
  it("normalizes even sizes and builds low-latency baseline H.264 args", () => {
    assert.deepEqual(normalizeEvenSize(1281, 719), { width: 1280, height: 718 });
    assert.deepEqual(computeXvfbScreenSize(1280, 720), { width: 1280, height: 720 });
    assert.deepEqual(computeXvfbScreenSize(3001, 1801), { width: 3000, height: 1800 });
    const args = buildFfmpegX11H264Args({ display: 101, width: 1921, height: 1081 });
    assert.ok(args.includes("1920x1080"));
    assert.ok(args.includes(":101.0+0,0"));
    assert.ok(args.includes("libx264"));
    assert.ok(args.includes("yuv420p"));
    assert.ok(args.includes("baseline"));
    assert.equal(args[args.indexOf("-threads") + 1], "4");
    assert.ok(args.includes("repeat-headers=1:sliced-threads=1:aud=1"));
  });

  it("reassembles multi-slice sliced-threads=1 frames into single keyframe and delta packets", () => {
    const asm = new AnnexBFrameAssembler();
    const aud = nalu("0910", 4);
    const sps = nalu(SAMPLE_SPS_HEX, 4);
    const pps = nalu(SAMPLE_PPS_HEX, 4);
    const idrSlice1 = nalu("6588840033", 4);
    const idrSlice2 = nalu("6588840044", 4);
    const pSlice1 = nalu("419a246c41", 4);
    const pSlice2 = nalu("419a246c42", 4);
    const stream = concat(aud, sps, pps, idrSlice1, idrSlice2, aud, pSlice1, pSlice2, aud);

    const packets = [...asm.append(stream, 10_000), ...asm.flush(20_000)];
    const headers = packets.map((p) => decodeFrameHeader(p));
    assert.deepEqual(
      headers.map((h) => h.kind),
      ["session", "config", "keyframe", "delta"],
    );
    const keyPayload = packets[2]!.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE);
    const deltaPayload = packets[3]!.subarray(VIDEO_FRAME_HEADER.HEADER_SIZE);
    assert.equal(keyPayload.byteLength, idrSlice1.byteLength + idrSlice2.byteLength);
    assert.equal(deltaPayload.byteLength, pSlice1.byteLength + pSlice2.byteLength);
  });

  it("reassembles fragmented 3B/4B Annex-B chunks into OSP session, config, keyframe, and delta packets", () => {
    const asm = new AnnexBFrameAssembler();
    const aud = nalu("0910", 4);
    const sps = nalu(SAMPLE_SPS_HEX, 4);
    const pps = nalu(SAMPLE_PPS_HEX, 4);
    const idr = nalu("6588840033", 3);
    const pSlice = nalu("419a246c41", 3);
    const stream = concat(aud, sps, pps, idr, aud, pSlice, aud);

    const packets: Uint8Array[] = [];
    // Feed in awkward byte slices to prove boundary resilience.
    for (let i = 0; i < stream.byteLength; i += 7) {
      packets.push(...asm.append(stream.subarray(i, i + 7), i * 100));
    }
    packets.push(...asm.flush(999_999));

    const headers = packets.map((p) => decodeFrameHeader(p));
    assert.deepEqual(
      headers.map((h) => h.kind),
      ["session", "config", "keyframe", "delta"],
    );
    assert.equal(headers[0]?.kind === "session" && headers[0].width, 1920);
    assert.equal(headers[0]?.kind === "session" && headers[0].height, 1080);
    assert.equal(headers[0]?.kind === "session" && headers[0].isClientResize, false);
    assert.ok(packets[1]!.byteLength > VIDEO_FRAME_HEADER.HEADER_SIZE);
    assert.equal(asm.width, 1920);
    assert.equal(asm.height, 1080);

    // Client resize re-emits session packet with isClientResize=true.
    asm.markClientResize();
    const resized = [...asm.append(concat(aud, sps, pps, idr, aud), 2_000_000), ...asm.flush(2_000_000)];
    assert.ok(resized.length >= 2, `Expected resized packets, got ${resized.length}`);
    assert.equal(decodeFrameHeader(resized[0]!).kind, "session");
    assert.equal(
      (() => {
        const h = decodeFrameHeader(resized[0]!);
        return h.kind === "session" ? h.isClientResize : false;
      })(),
      true,
    );
  });
});
