import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeFrameHeader, encodeFramePacket, encodeSessionPacket } from "@anyscreendive/protocol";
import { BrowserInstanceConfigSchema, normalizeBrowserUrl } from "../src/browser-discovery.ts";
import { mapBinaryKeycodeToEvent, mapDeviceInputToCdp } from "../src/input-map.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";
import { hasExactUserDataDirArg, parseSingletonLockTarget } from "../src/process-safety.ts";

describe("input mapping", () => {
  it("maps pointer, hover, scroll, text, modifiers, system_key, and clipboard to CDP commands", () => {
    assert.deepEqual(mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.25, button: "right" }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "right", clickCount: 1, modifiers: 0 } },
    ]);
    assert.deepEqual(mapDeviceInputToCdp({ type: "pointer", action: "hover", x: 1.5, y: -0.2 }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 1000, y: 0, button: "none", modifiers: 0 } },
    ]);
    assert.deepEqual(mapDeviceInputToCdp({ type: "scroll", x: 0.5, y: 0.5, deltaX: 10, deltaY: 120 }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 500, y: 400, deltaX: 10, deltaY: 120 } },
    ]);
    const keyPress = mapDeviceInputToCdp({ type: "key", key: "k", modifiers: ["ctrl", "shift"] }, 1000, 800);
    assert.equal(keyPress.length, 2);
    assert.equal(keyPress[0]?.kind === "cdp" && keyPress[0].params.modifiers, 10);
    assert.equal(keyPress[0]?.kind === "cdp" && "text" in keyPress[0].params, false);
    assert.deepEqual(mapDeviceInputToCdp({ type: "system_key", key: "back" }, 1000, 800), [{ kind: "history_back" }]);
    assert.deepEqual(mapDeviceInputToCdp({ type: "clipboard", text: "hi", paste: true }, 1000, 800), [{ kind: "clipboard", text: "hi", paste: true }]);
    assert.deepEqual(mapBinaryKeycodeToEvent(66), { type: "system_key", key: "enter" });
  });
});

describe("browser config and process safety helpers", () => {
  it("normalizes browser URLs and validates BrowserInstanceConfigSchema", () => {
    assert.equal(normalizeBrowserUrl("127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(normalizeBrowserUrl("example.org"), "https://example.org");
    assert.equal(normalizeBrowserUrl("about:blank"), "about:blank");
    const parsed = BrowserInstanceConfigSchema.parse({ name: "Test Browser", viewportWidth: "1280", viewportHeight: "720" });
    assert.equal(parsed.viewportWidth, 1280);
    assert.equal(parsed.headless, true);
    assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "" }).success, false);
  });

  it("matches exact --user-data-dir path boundaries and parses SingletonLock targets", () => {
    assert.equal(hasExactUserDataDirArg("chrome --user-data-dir=/tmp/profile-1 --headless=new", "/tmp/profile-1"), true);
    assert.equal(hasExactUserDataDirArg("chrome --user-data-dir=/tmp/profile-10 --headless=new", "/tmp/profile-1"), false);
    assert.equal(parseSingletonLockTarget("MacBook.local-48219"), 48219);
    assert.equal(parseSingletonLockTarget("invalid"), null);
  });

  it("round-trips OSP 12B/53-bit JPEG and Session frames and parses PNG header dims", () => {
    const sess = decodeFrameHeader(encodeSessionPacket(1280, 720, false));
    assert.deepEqual(sess, { kind: "session", width: 1280, height: 720, isClientResize: false, payloadSize: 0 });
    const jpegHeader = decodeFrameHeader(encodeFramePacket("jpeg", 123456, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])));
    assert.deepEqual(jpegHeader, { kind: "jpeg", ptsUs: 123456, payloadSize: 4 });
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(png.buffer);
    view.setUint32(16, 640, false);
    view.setUint32(20, 480, false);
    assert.deepEqual(parseImageDimensions(png), { width: 640, height: 480 });
  });
});
