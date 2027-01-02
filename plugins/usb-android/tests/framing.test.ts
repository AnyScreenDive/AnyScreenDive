import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import {
  BINARY_INPUT,
  VIDEO_FRAME_HEADER,
  decodeFrameHeader,
  encodeBinaryKeyPacket,
  encodeBinaryScrollPacket,
  encodeBinaryTextPacket,
  encodeBinaryTouchPacket,
  parseH264SpsDimensions,
  splitAnnexBNalus,
} from "@anyscreendive/protocol";
import { AndroidKeyCode, AndroidKeyEventMeta, ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import {
  ANDROID_KEYCODE_APP_SWITCH,
  SCRCPY_DEVICE_MSG_TYPE,
  ScrcpyDeviceMessageParser,
  ScrcpyStreamNormalizer,
  buildScrcpyServerArgs,
  computeScrollSegment,
  createScrcpyOptions,
  decodeBinaryInputPacket,
  isPngBuffer,
  mapSystemKeyToAndroid,
  mapW3cKeyToAndroid,
  normalizePointerCoords,
  parsePngDimensions,
  parseScrcpyPacketHeader,
  reduceTouchContact,
  segmentAsciiTextInput,
} from "../src/framing.ts";
import { encodeRawScreencapToJpeg, parseRawScreencapHeader } from "../src/scrcpy-utils.ts";

class BitWriter {
  private readonly bits: number[] = [];
  writeBits(val: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bits.push((val >> i) & 1);
  }
  writeUe(val: number): void {
    const code = val + 1;
    const len = 32 - Math.clz32(code);
    for (let i = 0; i < len - 1; i++) this.bits.push(0);
    this.writeBits(code, len);
  }
  toBytes(): Uint8Array {
    const byteLen = Math.ceil(this.bits.length / 8);
    const out = new Uint8Array(byteLen);
    for (let i = 0; i < this.bits.length; i++) {
      if (this.bits[i]) out[i >> 3]! |= 1 << (7 - (i & 7));
    }
    return out;
  }
}

function buildSpsNalu(opts: { width: number; height: number; profileIdc?: number; scalingMatrix?: boolean }): Uint8Array {
  const mbW = Math.ceil(opts.width / 16);
  const mbH = Math.ceil(opts.height / 16);
  const cropR = (mbW * 16 - opts.width) >> 1;
  const cropB = (mbH * 16 - opts.height) >> 1;
  const w = new BitWriter();
  const profile = opts.profileIdc ?? 66;
  w.writeBits(profile, 8);
  w.writeBits(0, 8);
  w.writeBits(40, 8);
  w.writeUe(0); // sps_id
  if (profile === 100) {
    w.writeUe(1); // chroma 4:2:0
    w.writeUe(0); // bit_depth_luma_minus8
    w.writeUe(0); // bit_depth_chroma_minus8
    w.writeBits(0, 1); // qpprime_y_zero_transform_bypass_flag
    w.writeBits(opts.scalingMatrix ? 1 : 0, 1);
    if (opts.scalingMatrix) {
      // 8 scaling lists, all absent
      for (let i = 0; i < 8; i++) w.writeBits(0, 1);
    }
  }
  w.writeUe(0); // log2_max_frame_num_minus4
  w.writeUe(0); // pic_order_cnt_type
  w.writeUe(0); // log2_max_pic_order_cnt_lsb_minus4
  w.writeUe(1); // max_num_ref_frames
  w.writeBits(0, 1); // gaps_in_frame_num_value_allowed_flag
  w.writeUe(mbW - 1);
  w.writeUe(mbH - 1);
  w.writeBits(1, 1); // frame_mbs_only_flag
  w.writeBits(1, 1); // direct_8x8_inference_flag
  if (cropR > 0 || cropB > 0) {
    w.writeBits(1, 1);
    w.writeUe(0);
    w.writeUe(cropR);
    w.writeUe(0);
    w.writeUe(cropB);
  } else {
    w.writeBits(0, 1);
  }
  const rbsp = w.toBytes();
  const escaped: number[] = [0, 0, 0, 1, 0x67];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros === 2 && b <= 0x03) {
      escaped.push(0x03);
      zeros = 0;
    }
    escaped.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return new Uint8Array(escaped);
}

function makeScrcpyPacket(opts: { isConfig?: boolean; isKeyframe?: boolean; ptsUs?: bigint; payload: Uint8Array }): Uint8Array {
  const buf = new Uint8Array(12 + opts.payload.byteLength);
  const view = new DataView(buf.buffer);
  let header = opts.ptsUs ?? 0n;
  if (opts.isConfig) header |= 1n << 63n;
  if (opts.isKeyframe) header |= 1n << 62n;
  view.setBigUint64(0, header, false);
  view.setUint32(8, opts.payload.byteLength, false);
  buf.set(opts.payload, 12);
  return buf;
}

test("splitAnnexBNalus and parseH264SpsDimensions handle Baseline, High Profile, and cropping", () => {
  const spsPortrait = buildSpsNalu({ width: 1080, height: 2400 });
  const pps = new Uint8Array([0, 0, 1, 0x68, 0xee, 0x38, 0x80]);
  const combined = new Uint8Array([...spsPortrait, ...pps]);
  const nalus = splitAnnexBNalus(combined);
  assert.equal(nalus.length, 2);
  assert.equal(nalus[0]![0]! & 0x1f, 7);
  assert.equal(nalus[1]![0]! & 0x1f, 8);
  assert.deepEqual(parseH264SpsDimensions(combined), { width: 1080, height: 2400 });

  const spsHigh = buildSpsNalu({ width: 1920, height: 1080, profileIdc: 100, scalingMatrix: true });
  assert.deepEqual(parseH264SpsDimensions(spsHigh), { width: 1920, height: 1080 });
});

test("ScrcpyStreamNormalizer emits 0x80/0x40/0x20/0x00, clamps 53-bit PTS, and re-emits config on rotation", () => {
  const normalizer = new ScrcpyStreamNormalizer(1_000n);
  const portraitSps = buildSpsNalu({ width: 1080, height: 1920 });
  const landscapeSps = buildSpsNalu({ width: 1920, height: 1080 });
  const pps = new Uint8Array([0, 0, 0, 1, 0x68, 0xee, 0x38, 0x80]);
  const idr = new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84]);
  const pFrame = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]);

  const raw1 = makeScrcpyPacket({ isConfig: true, payload: portraitSps });
  const hdr1 = parseScrcpyPacketHeader(raw1);
  assert.equal(hdr1.isConfig, true);
  const out1 = normalizer.append(raw1.subarray(0, 7), 1_000n);
  assert.equal(out1.length, 0);
  const out2 = normalizer.append(raw1.subarray(7), 1_000n);
  assert.deepEqual(out2.map((p) => p.kind), ["session", "config"]);
  assert.deepEqual(decodeFrameHeader(out2[0]!.rawPacket), {
    kind: "session",
    width: 1080,
    height: 1920,
    isClientResize: false,
    payloadSize: 0,
  });
  assert.equal(decodeFrameHeader(out2[1]!.rawPacket).kind, "config");

  const hugePts = (1n << 55n) + 99n;
  const out3 = normalizer.append(makeScrcpyPacket({ isKeyframe: true, ptsUs: hugePts, payload: idr }), 5_000n);
  assert.equal(out3.length, 1);
  const idrHeader = decodeFrameHeader(out3[0]!.rawPacket);
  assert.equal(idrHeader.kind, "keyframe");
  if (idrHeader.kind === "keyframe") {
    assert.ok(idrHeader.ptsUs <= VIDEO_FRAME_HEADER.PTS_SAFE_MAX);
    assert.equal(idrHeader.ptsUs, 4_000);
  }

  const out4 = normalizer.append(makeScrcpyPacket({ ptsUs: 100n, payload: pFrame }), 6_000n);
  assert.equal(out4.length, 1);
  const deltaHeader = decodeFrameHeader(out4[0]!.rawPacket);
  assert.equal(deltaHeader.kind, "delta");
  if (deltaHeader.kind === "delta") assert.equal(deltaHeader.ptsUs, 4_001);

  // Rotation discovered inside a keyframe updates latestConfigPayload and re-emits 0x80 + new 0x40 + 0x20.
  const rotatedKeyframe = new Uint8Array([...landscapeSps, ...pps, ...idr]);
  const out5 = normalizer.append(makeScrcpyPacket({ isKeyframe: true, ptsUs: 8_000n, payload: rotatedKeyframe }), 9_000n);
  assert.deepEqual(out5.map((p) => p.kind), ["session", "config", "keyframe"]);
  assert.deepEqual(decodeFrameHeader(out5[0]!.rawPacket), {
    kind: "session",
    width: 1920,
    height: 1080,
    isClientResize: false,
    payloadSize: 0,
  });
  const rotatedCfg = out5[1]!;
  assert.equal(rotatedCfg.kind, "config");
  assert.deepEqual(parseH264SpsDimensions(rotatedCfg.payload), { width: 1920, height: 1080 });
  assert.equal(splitAnnexBNalus(rotatedCfg.payload).length, 2);
});

test("coordinate mapping, touch reducer, scroll sign, key mapping, and binary input decoding", () => {
  assert.deepEqual(normalizePointerCoords(0.5, 1.2, 1080, 2400), {
    x: 540,
    y: 2399,
    videoWidth: 1080,
    videoHeight: 2400,
  });

  const s0 = { phase: "idle" as const, generation: 0 };
  const s1 = reduceTouchContact(s0, { type: "down", x: 0.2, y: 0.3 });
  assert.equal(s1.accept, true);
  assert.equal(reduceTouchContact(s1.nextState, { type: "down", x: 0.4, y: 0.5 }).accept, false);
  const resetAfterAbort = reduceTouchContact(s1.nextState, { type: "reset" });
  assert.equal(resetAfterAbort.nextState.phase, "idle");
  assert.equal(resetAfterAbort.nextState.generation, s1.nextState.generation + 1);
  assert.equal(reduceTouchContact(resetAfterAbort.nextState, { type: "down", x: 0.4, y: 0.5 }).accept, true);
  assert.equal(reduceTouchContact(s1.nextState, { type: "up", x: 0.2, y: 0.3 }).nextState.phase, "idle");

  const scrollDown = computeScrollSegment(0.5, 0.6, 0, 400);
  assert.ok(scrollDown && scrollDown.ny2 < scrollDown.ny1);
  assert.ok(Math.abs(scrollDown.ny2 - 0.1) < 1e-9);
  const normDown = computeScrollSegment(0.5, 0.8, 0, 0.6);
  assert.ok(normDown && Math.abs(normDown.ny2 - 0.2) < 1e-9);
  const normSmall = computeScrollSegment(0.5, 0.5, 0, -0.05);
  assert.ok(normSmall && Math.abs(normSmall.ny2 - 0.65) < 1e-9);
  const normFull = computeScrollSegment(0.5, 0.9, 0, 1.0);
  assert.ok(normFull && Math.abs(normFull.ny2 - 0.05) < 1e-9);
  const normHoriz = computeScrollSegment(0.5, 0.5, 0.4, 0);
  assert.ok(normHoriz && Math.abs(normHoriz.nx2 - 0.1) < 1e-9);
  assert.equal(computeScrollSegment(0.5, 0.5, 0, 0), null);

  assert.equal(mapSystemKeyToAndroid("home"), AndroidKeyCode.AndroidHome);
  assert.equal(mapSystemKeyToAndroid("back"), AndroidKeyCode.AndroidBack);
  assert.equal(mapSystemKeyToAndroid("app_switch"), ANDROID_KEYCODE_APP_SWITCH);
  assert.deepEqual(mapW3cKeyToAndroid("A", ["ctrl"]), {
    keyCode: AndroidKeyCode.KeyA,
    metaState: AndroidKeyEventMeta.Ctrl | AndroidKeyEventMeta.CtrlLeft | AndroidKeyEventMeta.Shift,
  });

  const touch = decodeBinaryInputPacket(encodeBinaryTouchPacket(BINARY_INPUT.TOUCH_ACTION_DOWN, 0.5, 0.25));
  assert.equal(touch?.kind, "event");
  assert.equal(touch?.kind === "event" && touch.event.type, "pointer");

  const scroll = decodeBinaryInputPacket(encodeBinaryScrollPacket(0.5, 0.5, 0, 120));
  assert.deepEqual(scroll?.kind === "event" && scroll.event.type === "scroll" ? scroll.event.deltaY : null, 120);

  const key = decodeBinaryInputPacket(encodeBinaryKeyPacket(AndroidKeyCode.AndroidBack));
  assert.deepEqual(key, { kind: "keycode", keycode: AndroidKeyCode.AndroidBack });

  const textPkt = encodeBinaryTextPacket("hello 中文");
  assert.deepEqual(decodeBinaryInputPacket(textPkt), { kind: "event", event: { type: "text", text: "hello 中文" } });
  // Truncated 0x01 header or payload must return null instead of emitting length bytes as text.
  assert.equal(decodeBinaryInputPacket(new Uint8Array([BINARY_INPUT.TYPE_TEXT, 0, 0, 0, 10, 0x61])), null);
  assert.equal(decodeBinaryInputPacket(new Uint8Array([BINARY_INPUT.TYPE_TEXT, 0x61])), null);
});

test("createScrcpyOptions, buildScrcpyServerArgs, and parsePngDimensions", () => {
  const options = createScrcpyOptions("12ab34cd", "smooth");
  const args = buildScrcpyServerArgs("ABC123", "/data/local/tmp/s.jar", "3.3.3", options);
  assert.equal(args[0], "-s");
  assert.equal(args[1], "ABC123");
  assert.ok(args.includes("tunnel_forward=true"));
  assert.ok(args.includes("audio=false"));
  assert.ok(!args.includes("clipboard_autosync=false"));
  assert.ok(args.includes("max_size=1280"));

  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(png.buffer);
  view.setUint32(16, 1080, false);
  view.setUint32(20, 2340, false);
  assert.equal(isPngBuffer(png), true);
  assert.equal(isPngBuffer(new Uint8Array([1, 2, 3])), false);
  assert.deepEqual(parsePngDimensions(png), { width: 1080, height: 2340 });
  assert.equal(parsePngDimensions(new Uint8Array([1, 2, 3])), null);
});

test("setClipboard serializes UTF-8 and Chinese text into valid control message bytes", () => {
  const options = createScrcpyOptions("12ab34cd", "sharp");
  const serializer = new ScrcpyControlMessageSerializer(options);
  const chinese = "何老师，请明天早上10点来1118会议室开会";

  const decodeSetClipboard = (packet: Uint8Array | [Uint8Array, Promise<void>], expectedPaste: number) => {
    assert.ok(packet instanceof Uint8Array, "sequence 0n must return bytes directly without ack promise");
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    assert.equal(packet[0], 9, "SetClipboard control message type is 9");
    assert.equal(view.getBigUint64(1, false), 0n);
    assert.equal(packet[9], expectedPaste);
    const contentLen = view.getUint32(10, false);
    assert.equal(packet.byteLength, 14 + contentLen);
    return new TextDecoder().decode(packet.subarray(14));
  };

  // Non-ASCII text injection path uses setClipboard with paste=true.
  const textPacket = serializer.setClipboard({ sequence: 0n, paste: true, content: chinese });
  assert.equal(decodeSetClipboard(textPacket, 1), chinese);

  // Explicit clipboard path uses setClipboard with paste=false.
  const clipboardPacket = serializer.setClipboard({ sequence: 0n, paste: false, content: chinese });
  assert.equal(decodeSetClipboard(clipboardPacket, 0), chinese);
});

test("segmentAsciiTextInput splits ASCII newlines/tabs into injectText and key segments without clipboard fallback", () => {
  assert.deepEqual(segmentAsciiTextInput(""), []);
  assert.deepEqual(segmentAsciiTextInput("hello world"), [{ kind: "text", value: "hello world" }]);
  assert.deepEqual(segmentAsciiTextInput("a\r\nb\tc\n"), [
    { kind: "text", value: "a" },
    { kind: "key", key: "enter", keyCode: AndroidKeyCode.Enter },
    { kind: "text", value: "b" },
    { kind: "key", key: "tab", keyCode: AndroidKeyCode.Tab },
    { kind: "text", value: "c" },
    { kind: "key", key: "enter", keyCode: AndroidKeyCode.Enter },
  ]);
  assert.deepEqual(segmentAsciiTextInput("\n\t"), [
    { kind: "key", key: "enter", keyCode: AndroidKeyCode.Enter },
    { kind: "key", key: "tab", keyCode: AndroidKeyCode.Tab },
  ]);
  assert.equal(segmentAsciiTextInput("hello 中文\nline2"), null);
  assert.equal(segmentAsciiTextInput("lone\rcarriage"), null);
});

test("ScrcpyDeviceMessageParser handles fragmented UTF-8 clipboard, ack sequence, UHID skip, and bounds", () => {
  const parser = new ScrcpyDeviceMessageParser({ maxClipboardBytes: 10, maxBufferBytes: 128 });
  const textBytes = new TextEncoder().encode("你好世界A"); // 13 bytes: 4*3 + 1
  const clip = new Uint8Array(5 + textBytes.byteLength);
  clip[0] = SCRCPY_DEVICE_MSG_TYPE.CLIPBOARD;
  new DataView(clip.buffer).setUint32(1, textBytes.byteLength, false);
  clip.set(textBytes, 5);

  const ack = new Uint8Array(9);
  ack[0] = SCRCPY_DEVICE_MSG_TYPE.ACK_CLIPBOARD;
  new DataView(ack.buffer).setBigUint64(1, 0x0102030405060708n, false);

  const uhid = new Uint8Array([SCRCPY_DEVICE_MSG_TYPE.UHID_OUTPUT, 0, 1, 0, 2, 0xaa, 0xbb]);
  const stream = new Uint8Array([...clip, ...ack, ...uhid]);

  // Feed in 3-byte fragmented TCP chunks across headers, UTF-8 characters, and message boundaries.
  const messages = [];
  for (let i = 0; i < stream.byteLength; i += 3) {
    messages.push(...parser.append(stream.subarray(i, i + 3)));
  }
  assert.deepEqual(messages, [
    { type: "clipboard", text: "你好世", byteLength: 9, truncated: true },
    { type: "ack_clipboard", sequence: 0x0102030405060708n },
    { type: "uhid_output", id: 1, size: 2 },
  ]);

  assert.throws(() => parser.append(new Uint8Array(200)), RangeError);
  assert.throws(() => parser.append(new Uint8Array([99, 0])), RangeError);
});

test("parseRawScreencapHeader and encodeRawScreencapToJpeg handle 12B/16B RGBA, bounds, and downscaling", async () => {
  const makeRaw = (w: number, h: number, format: number, headerBytes: 12 | 16, extra = 0) => {
    const out = new Uint8Array(extra + headerBytes + w * h * 4);
    const view = new DataView(out.buffer, extra);
    view.setUint32(0, w, true);
    view.setUint32(4, h, true);
    view.setUint32(8, format, true);
    if (headerBytes === 16) view.setUint32(12, 1, true);
    for (let i = extra + headerBytes; i < out.byteLength; i += 4) {
      out[i] = 40;
      out[i + 1] = 120;
      out[i + 2] = 220;
      out[i + 3] = 255;
    }
    return extra > 0 ? out.subarray(extra) : out;
  };

  assert.equal(parseRawScreencapHeader(new Uint8Array(0)), null);
  assert.equal(parseRawScreencapHeader(new Uint8Array(11)), null);
  assert.equal(parseRawScreencapHeader(makeRaw(8, 8, 2, 12)), null);
  assert.equal(parseRawScreencapHeader(makeRaw(0, 8, 1, 12)), null);
  assert.equal(parseRawScreencapHeader(makeRaw(8_193, 4, 1, 12)), null);
  assert.equal(parseRawScreencapHeader(makeRaw(8, 8, 1, 12).subarray(0, 12 + 8 * 8 * 4 - 1)), null);

  const raw12 = makeRaw(64, 32, 1, 12);
  const hdr12 = parseRawScreencapHeader(raw12);
  assert.deepEqual(hdr12, { width: 64, height: 32, format: 1, headerBytes: 12 });
  const smallJpeg = await encodeRawScreencapToJpeg(raw12, hdr12!);
  assert.equal(smallJpeg.width, 64);
  assert.equal(smallJpeg.height, 32);
  const smallBytes = Buffer.from(smallJpeg.dataBase64, "base64");
  assert.deepEqual([...smallBytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.equal((await sharp(smallBytes).metadata()).format, "jpeg");

  const raw16Offset = makeRaw(1600, 800, 1, 16, 7);
  const hdr16 = parseRawScreencapHeader(raw16Offset);
  assert.deepEqual(hdr16, { width: 1600, height: 800, format: 1, headerBytes: 16 });
  const scaledJpeg = await encodeRawScreencapToJpeg(raw16Offset, hdr16!);
  assert.equal(scaledJpeg.width, 1470);
  assert.equal(scaledJpeg.height, 735);
  const scaledMeta = await sharp(Buffer.from(scaledJpeg.dataBase64, "base64")).metadata();
  assert.equal(scaledMeta.format, "jpeg");
  assert.equal(scaledMeta.width, 1470);
  assert.equal(scaledMeta.height, 735);
});
