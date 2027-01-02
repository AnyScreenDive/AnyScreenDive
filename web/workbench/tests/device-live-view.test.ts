import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDeviceScreenshotPumpUrl,
  computeAdaptivePumpIntervalMs,
  decodeScreenshotResponseToBlob,
  isH264OnlyCodecs,
  shouldStartScreenshotPump,
} from "../src/components/screenshotPump.ts";
import { pickInitialDeviceSessionId } from "../src/components/sessionHelpers.ts";
import {
  classifyLiveViewProbeResponse,
  initialDeviceLiveViewState,
  sanitizeLiveViewError,
  syncLiveViewResolution,
} from "../src/components/useDeviceLiveView.ts";
import { normalizeDeviceList } from "../src/store/apiClient.ts";

describe("useDeviceLiveView pure helpers", () => {
  it("maps initial device.liveView.state conservatively", () => {
    assert.equal(initialDeviceLiveViewState("preparing"), "preparing");
    assert.equal(initialDeviceLiveViewState("unavailable"), "unavailable");
    assert.equal(initialDeviceLiveViewState("unauthorized"), "unauthorized");
    assert.equal(initialDeviceLiveViewState("ready"), "ready");
    assert.equal(initialDeviceLiveViewState(null), "ready");
    assert.equal(initialDeviceLiveViewState(undefined), "ready");
  });

  it("classifies probe HTTP statuses without masking auth/404/unavailable errors", () => {
    assert.deepEqual(classifyLiveViewProbeResponse(200), {
      nextState: "ready",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifyLiveViewProbeResponse(401), {
      nextState: "unauthorized",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifyLiveViewProbeResponse(404), {
      nextState: "unavailable",
      refreshDevices: true,
      retry: false,
    });
    assert.deepEqual(classifyLiveViewProbeResponse(503, { preparing: true }), {
      nextState: "preparing",
      refreshDevices: false,
      retry: true,
    });
    assert.deepEqual(classifyLiveViewProbeResponse(503, { preparing: false }), {
      nextState: "unavailable",
      refreshDevices: false,
      retry: false,
    });
    assert.deepEqual(classifyLiveViewProbeResponse(502), {
      nextState: "unavailable",
      refreshDevices: false,
      retry: false,
    });
  });

  it("posts vendor-neutral even-pixel osp:live-view-resize message to iframe", () => {
    const posted: Array<{ msg: unknown; targetOrigin: string }> = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { origin: "https://host.local:19627" } };
    try {
      const fakeIframe = {
        contentWindow: {
          postMessage(msg: unknown, targetOrigin: string) {
            posted.push({ msg, targetOrigin });
          },
        },
      } as unknown as HTMLIFrameElement;
      syncLiveViewResolution(1441, 901, fakeIframe);
      assert.deepEqual(posted, [
        {
          msg: { type: "osp:live-view-resize", width: 1442, height: 902 },
          targetOrigin: "https://host.local:19627",
        },
      ]);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("sanitizes liveView.error control chars and caps excessive length", () => {
    assert.equal(sanitizeLiveViewError("  bad\n\tmsg\u0007  "), "bad msg");
    assert.equal(sanitizeLiveViewError("   "), null);
    assert.equal(sanitizeLiveViewError(42), null);
    const long = sanitizeLiveViewError("x".repeat(300));
    assert.ok(long && long.length === 241 && long.endsWith("…"));
  });

  it("preserves typed device.liveView through normalizeDeviceList", () => {
    const items = normalizeDeviceList({
      devices: [
        {
          pluginId: "chrome-cdp",
          id: "c1",
          name: "Chrome 1",
          platform: "web",
          state: "available",
          liveView: { path: "/stream/live/chrome-cdp/c1/", state: "preparing", error: "warming" },
          capabilities: { platform: "web", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 1920, nativeHeight: 1080 },
        },
        {
          pluginId: "chrome-cdp",
          id: "c2",
          name: "Chrome 2",
          platform: "web",
          state: "available",
          liveView: { path: "   " },
          capabilities: { platform: "web", codecs: ["jpeg"], inputs: ["mouse"], nativeWidth: 1920, nativeHeight: 1080 },
        },
      ],
    });
    assert.deepEqual(items[0]?.liveView, {
      path: "/stream/live/chrome-cdp/c1/",
      state: "preparing",
      error: "warming",
    });
    assert.equal(items[1]?.liveView, undefined);
  });

  it("drives adaptive screenshot pump eligibility, interval backoff, and JSON/binary decoding", async () => {
    assert.equal(isH264OnlyCodecs(["h264"]), true);
    assert.equal(isH264OnlyCodecs(["h264", "jpeg"]), false);
    assert.equal(isH264OnlyCodecs(["dirty-rect"]), false);

    assert.equal(shouldStartScreenshotPump({
      tier: "jpeg", connected: true, wsFramesRendered: 0, codecs: ["h264"], fallbackReason: "insecure_context", elapsedMsSinceConnect: 0,
    }), true);
    assert.equal(shouldStartScreenshotPump({
      tier: "jpeg", connected: true, wsFramesRendered: 0, fallbackReason: "sw_codec_unsupported", elapsedMsSinceConnect: 0,
    }), true);
    assert.equal(shouldStartScreenshotPump({
      tier: "jpeg", connected: true, wsFramesRendered: 0, fallbackReason: "insecure_context", elapsedMsSinceConnect: 500,
    }), false);
    assert.equal(shouldStartScreenshotPump({
      tier: "jpeg", connected: true, wsFramesRendered: 0, fallbackReason: "insecure_context", elapsedMsSinceConnect: 1200,
    }), true);
    assert.equal(shouldStartScreenshotPump({
      tier: "jpeg", connected: true, wsFramesRendered: 1, codecs: ["h264"], fallbackReason: "sw_codec_unsupported", elapsedMsSinceConnect: 2000,
    }), false);
    assert.equal(shouldStartScreenshotPump({
      tier: "webcodecs-hw", connected: true, wsFramesRendered: 0, codecs: ["h264"], elapsedMsSinceConnect: 5000,
    }), false);

    assert.equal(computeAdaptivePumpIntervalMs(20, true), 180);
    assert.equal(computeAdaptivePumpIntervalMs(400, true), 240);
    assert.equal(computeAdaptivePumpIntervalMs(1500, true), 400);
    assert.equal(computeAdaptivePumpIntervalMs(100, false), 600);
    assert.equal(buildDeviceScreenshotPumpUrl("usb-android", "dev 1"), "/api/v1/devices/usb-android/dev%201/screenshot?maxEdge=1080&quality=65");

    const jsonRes = new Response(JSON.stringify({ ok: true, mimeType: "image/jpeg", dataBase64: btoa("jpegdata") }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const decodedJson = await decodeScreenshotResponseToBlob(jsonRes);
    assert.equal(decodedJson.stop, false);
    assert.equal(decodedJson.blob?.type, "image/jpeg");
    assert.equal(decodedJson.blob?.size, 8);

    const binRes = new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { "content-type": "image/jpeg" } });
    const decodedBin = await decodeScreenshotResponseToBlob(binRes);
    assert.equal(decodedBin.stop, false);
    assert.equal(decodedBin.blob?.size, 3);

    const authRes = new Response("denied", { status: 401 });
    assert.deepEqual(await decodeScreenshotResponseToBlob(authRes), { blob: null, stop: true });
  });

  it("auto-selects an active running session ahead of newer idle sessions", () => {
    assert.equal(pickInitialDeviceSessionId([]), null);
    assert.equal(pickInitialDeviceSessionId([
      { sessionId: "s-idle", title: "Idle", createdAtMs: 2, updatedAtMs: 200, status: "idle", isRunning: false },
      { sessionId: "s-run", title: "Running", createdAtMs: 1, updatedAtMs: 100, status: "running", isRunning: true },
    ] as never), "s-run");
    assert.equal(pickInitialDeviceSessionId([
      { sessionId: "s-stream", title: "Streaming", createdAtMs: 1, updatedAtMs: 100, status: "streaming" },
      { sessionId: "s-old", title: "Old", createdAtMs: 2, updatedAtMs: 200, status: "idle" },
    ] as never), "s-stream");
    assert.equal(pickInitialDeviceSessionId([
      { sessionId: "s-first", title: "First", createdAtMs: 1, updatedAtMs: 200, status: "idle" },
      { sessionId: "s-second", title: "Second", createdAtMs: 2, updatedAtMs: 100, status: "idle" },
    ] as never), "s-first");
  });
});
