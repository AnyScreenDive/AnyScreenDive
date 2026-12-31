import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
});
