import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CORE_ERROR_CODES, decodeFrameHeader, encodeFramePacket, encodeSessionPacket, OspPluginError } from "@anyscreendive/protocol";
import {
  BrowserInstanceConfigSchema,
  BrowserInstanceStore,
  discoverBrowserBuilds,
  INSTANCE_CONFIG_JSON_SCHEMA,
  isValidProfileDirectory,
  normalizeBrowserUrl,
  resolveBrowserExecutable,
} from "../src/browser-discovery.ts";
import {
  attachReady,
  beginClosing,
  beginConnecting,
  evaluateResizeGuard,
  finishClosed,
  patchAttached,
  releaseToIdle,
  setConnectingProcess,
  type SessionLifecycleState,
} from "../src/session-state.ts";
import {
  clampViewportSize,
  computeScreenshotSize,
  computeScreencastSize,
  computeStreamFrameSize,
  mapBinaryKeycodeToEvent,
  mapDeviceInputToCdp,
  mapNormalizedToCssPoint,
  modifiersBitmask,
  normalizeKeyName,
  resolveLocateQueryCoords,
} from "../src/input-map.ts";
import {
  buildLocateElementsJs,
  compactPageFormControlsForText,
  DEFAULT_PAGE_TEXT_CONTROL_LIMIT,
  DEFAULT_PAGE_TEXT_MAX_CHARS,
  MAX_PAGE_SELECT_OPTIONS,
  MAX_PAGE_SELECT_OPTION_TEXT_CHARS,
  MAX_PAGE_TEXT_CONTROLS_JSON_CHARS,
  normalizePageFormControls,
  slicePageText,
} from "../src/dom-helpers.ts";
import { isCachedJpegFrameValid, type CachedJpegFrame } from "../src/cdp-stream-ops.ts";
import { buildPageDiagnosticsPayload, isScreenshotDimensionMatch, resolveNavigateTargetUrl } from "../src/cdp-targets.ts";
import { WebNetworkState } from "../src/web-network.ts";
import { CHROME_CDP_PROMPT_INSTRUCTIONS, CHROME_TOOL_SPECS, executeChromeTool } from "../src/tools.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";
import { buildManagedChromeLaunchArgs, hasExactUserDataDirArg, parseSingletonLockTarget, shouldDisableChromeSandbox } from "../src/process-safety.ts";

describe("input mapping", () => {
  it("maps pointer, hover, scroll, text, modifiers, system_key, and clipboard to CDP commands", () => {
    assert.deepEqual(mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.25, button: "right" }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "right", buttons: 2, clickCount: 1, modifiers: 0 } },
    ]);
    assert.deepEqual(
      mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.25, modifiers: ["ctrl", "shift"] } as Parameters<typeof mapDeviceInputToCdp>[0], 1000, 800),
      [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "left", buttons: 1, clickCount: 1, modifiers: 10 } }],
    );
    assert.deepEqual(
      mapDeviceInputToCdp({ type: "pointer", action: "hover", x: 0.5, y: 0.25, modifiers: ["meta"] } as Parameters<typeof mapDeviceInputToCdp>[0], 1000, 800),
      [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 500, y: 200, button: "none", modifiers: 4 } }],
    );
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
    const editCases: Array<[string, Array<"ctrl" | "meta" | "shift" | "alt">, string[] | undefined]> = [
      ["z", ["meta"], ["undo"]],
      ["z", ["meta", "shift"], ["redo"]],
      ["y", ["ctrl"], ["redo"]],
      ["a", ["ctrl", "alt"], undefined],
    ];
    for (const [k, mods, expected] of editCases) {
      const mapped = mapDeviceInputToCdp({ type: "key", key: k, action: "down", modifiers: mods }, 1000, 800);
      assert.equal(mapped[0]?.kind, "cdp");
      assert.deepEqual(mapped[0]?.kind === "cdp" ? mapped[0].params.commands : undefined, expected);
    }
    assert.deepEqual(mapDeviceInputToCdp({ type: "system_key", key: "back" }, 1000, 800), [{ kind: "history_back" }]);
    assert.deepEqual(
      mapDeviceInputToCdp({ type: "system_key", key: "forward" } as unknown as Parameters<typeof mapDeviceInputToCdp>[0], 1000, 800),
      [{ kind: "history_forward" }],
    );
    assert.deepEqual(mapDeviceInputToCdp({ type: "clipboard", text: "hi", paste: true }, 1000, 800), [{ kind: "clipboard", text: "hi", paste: true }]);
    assert.deepEqual(mapBinaryKeycodeToEvent(66), { type: "system_key", key: "enter" });
    assert.deepEqual(mapDeviceInputToCdp({ type: "resize", width: 2560, height: 1440 }, 1920, 1080), [
      { kind: "resize", width: 2560, height: 1440 },
    ]);
    assert.deepEqual(mapDeviceInputToCdp({ type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 0 }, 1000, 800), []);
    assert.deepEqual(mapDeviceInputToCdp({ type: "scroll", x: 0.5, y: 0.5, deltaX: 10.9, deltaY: 120.7 }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 500, y: 400, deltaX: 10, deltaY: 120 } },
    ]);
    assert.deepEqual(mapDeviceInputToCdp({ type: "wait", durationMs: 250 }, 1920, 1080), [
      { kind: "wait", durationMs: 250 },
    ]);
  });

  it("normalizes standard key aliases and editing shortcuts to CDP key events", () => {
    assert.equal(normalizeKeyName("up"), "ArrowUp");
    assert.equal(normalizeKeyName("arrow_down"), "ArrowDown");
    assert.equal(normalizeKeyName("left"), "ArrowLeft");
    assert.equal(normalizeKeyName("right"), "ArrowRight");
    assert.equal(normalizeKeyName("page_down"), "PageDown");
    assert.equal(normalizeKeyName("esc"), "Escape");
    assert.equal(normalizeKeyName("enter"), "Enter");
    assert.equal(normalizeKeyName("bksp"), "Backspace");
    assert.equal(normalizeKeyName("del"), "Delete");
    assert.equal(normalizeKeyName(" "), "Space");

    const aliasCases: Array<[string, string, string, number]> = [
      ["up", "ArrowUp", "ArrowUp", 38],
      ["arrow_up", "ArrowUp", "ArrowUp", 38],
      ["ArrowUp", "ArrowUp", "ArrowUp", 38],
      ["down", "ArrowDown", "ArrowDown", 40],
      ["arrow_down", "ArrowDown", "ArrowDown", 40],
      ["ArrowDown", "ArrowDown", "ArrowDown", 40],
      ["left", "ArrowLeft", "ArrowLeft", 37],
      ["arrow_left", "ArrowLeft", "ArrowLeft", 37],
      ["ArrowLeft", "ArrowLeft", "ArrowLeft", 37],
      ["right", "ArrowRight", "ArrowRight", 39],
      ["arrow_right", "ArrowRight", "ArrowRight", 39],
      ["ArrowRight", "ArrowRight", "ArrowRight", 39],
      ["tab", "Tab", "Tab", 9],
      ["Tab", "Tab", "Tab", 9],
      ["home", "Home", "Home", 36],
      ["End", "End", "End", 35],
      ["PageUp", "PageUp", "PageUp", 33],
      ["page_down", "PageDown", "PageDown", 34],
      ["escape", "Escape", "Escape", 27],
      ["enter", "Enter", "Enter", 13],
      ["backspace", "Backspace", "Backspace", 8],
      ["delete", "Delete", "Delete", 46],
    ];
    for (const [raw, key, code, vk] of aliasCases) {
      const [down] = mapDeviceInputToCdp({ type: "key", key: raw, action: "down" }, 1000, 800);
      assert.equal(down?.kind, "cdp");
      assert.equal(down?.kind === "cdp" && down.method, "Input.dispatchKeyEvent");
      const params = down?.kind === "cdp" ? down.params : {};
      assert.equal(params.key, key, raw);
      assert.equal(params.code, code, raw);
      assert.equal(params.windowsVirtualKeyCode, vk, raw);
    }

    for (const mod of ["ctrl", "meta"] as const) {
      const expectedMask = mod === "ctrl" ? 2 : 4;
      for (const [k, commands] of [["a", ["selectAll"]], ["c", ["copy"]], ["v", ["paste"]], ["x", ["cut"]]] as const) {
        const mapped = mapDeviceInputToCdp({ type: "key", key: k, action: "down", modifiers: [mod] }, 1000, 800);
        const params = mapped[0]?.kind === "cdp" ? mapped[0].params : {};
        assert.equal(params.key, k);
        assert.equal(params.code, `Key${k.toUpperCase()}`);
        assert.equal(params.windowsVirtualKeyCode, k.toUpperCase().charCodeAt(0));
        assert.equal(params.modifiers, expectedMask);
        assert.deepEqual(params.commands, commands);
      }
    }
    assert.equal(modifiersBitmask(["ctrl", "shift"]), 10);
    assert.equal(modifiersBitmask(["meta"]), 4);

    assert.deepEqual(mapDeviceInputToCdp({ type: "system_key", key: "home" }, 1000, 800)[0], {
      kind: "cdp",
      method: "Input.dispatchKeyEvent",
      params: {
        type: "keyDown",
        key: "Home",
        modifiers: 0,
        code: "Home",
        windowsVirtualKeyCode: 36,
        nativeVirtualKeyCode: 36,
      },
    });
    assert.deepEqual(mapBinaryKeycodeToEvent(19), { type: "key", key: "ArrowUp" });
    assert.deepEqual(mapBinaryKeycodeToEvent(61), { type: "key", key: "Tab" });
    assert.deepEqual(mapBinaryKeycodeToEvent(3), { type: "system_key", key: "home" });
  });

  it("maps normalized [0, 1] coords strictly to CSS logical pixels even at deviceScaleFactor=2", () => {
    const parsed = BrowserInstanceConfigSchema.parse({ name: "Retina", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    assert.equal(parsed.deviceScaleFactor, 2);
    assert.equal(parsed.quality, 85);
    assert.deepEqual(mapNormalizedToCssPoint(0.5, 0.25, parsed.viewportWidth, parsed.viewportHeight), { x: 960, y: 270 });
    const click = mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" }, 1920, 1080);
    assert.deepEqual(click, [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 960, y: 540, button: "left", buttons: 1, clickCount: 1, modifiers: 0 } },
    ]);
    assert.deepEqual(computeStreamFrameSize(1920, 1080), { width: 1920, height: 1080 });
    assert.deepEqual(computeStreamFrameSize(1280, 720), { width: 1280, height: 720 });
    assert.deepEqual(computeStreamFrameSize(1440, 900), { width: 1440, height: 900 });
    assert.deepEqual(computeStreamFrameSize(1366, 768), { width: 1366, height: 768 });
    assert.deepEqual(computeStreamFrameSize(1920, 1081), { width: 1918, height: 1080 });
    assert.deepEqual(computeStreamFrameSize(2000, 1000), { width: 1920, height: 960 });
    assert.deepEqual(computeStreamFrameSize(2560, 1440), { width: 1920, height: 1080 });
    assert.deepEqual(computeStreamFrameSize(3840, 2160), { width: 1920, height: 1080 });
    assert.deepEqual(computeStreamFrameSize(1000, 1900), { width: 568, height: 1079 });
    assert.deepEqual(computeScreenshotSize(1920, 1080, 2), { width: 2560, height: 1440 });
    assert.deepEqual(computeScreenshotSize(1280, 720, 2), { width: 2560, height: 1440 });
    assert.deepEqual(computeScreenshotSize(1440, 900, 2), { width: 2304, height: 1440 });
    assert.deepEqual(computeScreenshotSize(1366, 768, 2), { width: 2559, height: 1439 });
    assert.deepEqual(computeScreenshotSize(3000, 1000, 1), { width: 2559, height: 853 });
    assert.deepEqual(computeScreencastSize(1920, 1080, 2), { maxWidth: 2560, maxHeight: 1440 });
    // Both stream and screenshot dimensions must be idempotent clip fixed points.
    for (let w = 320; w <= 3840; w += 137) {
      for (let h = 240; h <= 2160; h += 193) {
        const stream = computeStreamFrameSize(w, h);
        assert.deepEqual(computeStreamFrameSize(stream.width, stream.height), stream, `stream fixed point ${w}x${h}`);
        assert.ok(stream.width <= 1920 && stream.height <= 1080);
        for (const dsf of [1, 2]) {
          const shot = computeScreenshotSize(w, h, dsf);
          const physW = w * dsf;
          const physH = h * dsf;
          const scale = Math.min(1, shot.width / physW, shot.height / physH);
          assert.equal(Math.round(physW * scale), shot.width, `clip W ${w}x${h}@${dsf}`);
          assert.equal(Math.round(physH * scale), shot.height, `clip H ${w}x${h}@${dsf}`);
        }
      }
    }
    assert.deepEqual(clampViewportSize(100, 9000), { width: 320, height: 2160 });
    const resolve = (query: Partial<Parameters<typeof resolveLocateQueryCoords>[0]>) =>
      resolveLocateQueryCoords({ viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440, ...query });
    assert.deepEqual(resolve({ x: 0.5, y: 0.25, radius: 0.1 }), { cssX: 960, cssY: 270, cssRadius: 192, resolvedSpace: "normalized" });
    assert.deepEqual(resolve({ x: 1280, y: 720, radius: 160, coordSpace: "frame" }), { cssX: 960, cssY: 540, cssRadius: 120, resolvedSpace: "frame" });
    assert.deepEqual(resolve({ x: 2560, y: 1440, radius: 200 }), { cssX: 1920, cssY: 1080, cssRadius: 150, resolvedSpace: "frame" });
    const modelShot = { x: 735, y: 413.5, radius: 147, screenSize: { width: 1470, height: 827 } };
    const fromModelShot = resolve(modelShot);
    assert.equal(fromModelShot.resolvedSpace, "frame");
    assert.ok(Math.abs(fromModelShot.cssX - 960) < 0.01);
    assert.ok(Math.abs(fromModelShot.cssY - 540) < 0.01);
    assert.ok(Math.abs(fromModelShot.cssRadius - 192) < 0.2);
    assert.deepEqual(resolve({ ...modelShot, coordSpace: "css" }), { cssX: 735, cssY: 413.5, cssRadius: 147, resolvedSpace: "css" });
    // Pixel (1, 1) must not be misguessed as normalized bottom-right.
    assert.deepEqual(resolve({ x: 1, y: 1, radius: 40 }), { cssX: 1, cssY: 1, cssRadius: 40, resolvedSpace: "css" });
    assert.equal(resolve({ x: 1, y: 1, radius: 40, screenSize: { width: 1470, height: 827 } }).resolvedSpace, "frame");
    const initUrlProp = INSTANCE_CONFIG_JSON_SCHEMA.properties.initialUrl;
    assert.ok(initUrlProp && initUrlProp.type === "string" && initUrlProp.format === undefined);
    assert.equal(typeof CHROME_CDP_PROMPT_INSTRUCTIONS, "string");
    assert.ok(CHROME_CDP_PROMPT_INSTRUCTIONS.trim().length > 0);
    assert.equal(CHROME_TOOL_SPECS.length, 20);
    for (const tool of CHROME_TOOL_SPECS) {
      assert.equal(tool.params.type, "object");
      assert.equal(typeof tool.params.properties, "object");
      assert.equal(typeof tool.writeAction, "boolean");
    }
    assert.ok(CHROME_TOOL_SPECS.some((t) => t.name === "clear_network_log"));
    assert.ok(CHROME_TOOL_SPECS.some((t) => t.name === "seed_storage"));
    const readOnlyNames = ["list_tabs", "http_count", "locate_elements", "page_diagnostics", "eval_console_errors", "get_page_text"];
    for (const name of readOnlyNames) {
      const spec = CHROME_TOOL_SPECS.find((t) => t.name === name);
      assert.equal(spec?.readOnly, true, `${name} must be readOnly`);
      assert.equal(spec?.writeAction, false, `${name} must not be a writeAction`);
    }
    const navigationNames = ["navigate", "back", "forward", "switch_tab", "new_tab", "close_tab", "resize_viewport", "reconnect", "clear_network_log"];
    for (const name of navigationNames) {
      const spec = CHROME_TOOL_SPECS.find((t) => t.name === name);
      assert.equal(spec?.writeAction, false, `${name} must not be a writeAction`);
    }
    const mutatorNames = ["set_http_mock", "clear_http_mock", "set_cookies", "seed_storage", "set_headers"];
    for (const name of mutatorNames) {
      const spec = CHROME_TOOL_SPECS.find((t) => t.name === name);
      assert.equal(spec?.readOnly, false, `${name} must not be readOnly`);
      assert.equal(spec?.writeAction, true, `${name} must be a writeAction`);
    }
    const pageTextTool = CHROME_TOOL_SPECS.find((t) => t.name === "get_page_text");
    assert.equal(pageTextTool?.idempotent, true);
    const pageTextProps = pageTextTool?.params.properties as Record<string, Record<string, unknown>> | undefined;
    assert.ok(pageTextProps?.selector && pageTextProps?.offset && pageTextProps?.maxChars);
    assert.equal(pageTextProps?.offset?.default, 0);
    assert.equal(pageTextProps?.maxChars?.default, 4000);
    assert.equal(pageTextProps?.maxChars?.maximum, 16000);
    assert.ok(pageTextProps?.includeControls);
    const locateTool = CHROME_TOOL_SPECS.find((t) => t.name === "locate_elements");
    const locateProps = locateTool?.params.properties as Record<string, Record<string, unknown>> | undefined;
    assert.ok(locateProps?.tag);
    const locateJs = buildLocateElementsJs({ query: "PAY-42", hasXY: false, cssX: -1, cssY: -1, cssRadius: 200, scaleX: 1, scaleY: 1, limit: 8 });
    for (const tag of ["strong", "em", "p", "code", "h1", "h6", "footer", "mark", "summary"]) {
      assert.ok(locateJs.includes(tag), `LOCATE_SEL missing ${tag}`);
    }
    assert.ok(locateJs.includes("ch.matches(LOCATE_SEL)"));
    assert.ok(locateJs.includes("shadowRoot"));
    assert.ok(locateJs.includes("IFRAME"));
    assert.ok(locateJs.includes("inert"));
    assert.ok(locateJs.includes("aria-hidden"));
    const tagLocateJs = buildLocateElementsJs({ query: "", tag: "select", hasXY: false, cssX: -1, cssY: -1, cssRadius: 200, scaleX: 1, scaleY: 1, limit: 8 });
    assert.ok(tagLocateJs.includes('tagFilter = "select"'));
    assert.ok(tagLocateJs.includes("selectedText"));
    const navTool = CHROME_TOOL_SPECS.find((t) => t.name === "navigate");
    assert.equal(navTool?.params.required, undefined);
    assert.ok((navTool?.params.properties as Record<string, unknown> | undefined)?.reload);
    assert.ok((navTool?.params.properties as Record<string, unknown> | undefined)?.url);
    const mockTool = CHROME_TOOL_SPECS.find((t) => t.name === "set_http_mock");
    assert.deepEqual(mockTool?.params.required, ["rules"]);
  });
});

describe("browser config and process safety helpers", () => {
  it("normalizes browser URLs, enforces scheme/profile/browserPath allowlists, and hardens Chrome args", async () => {
    assert.equal(normalizeBrowserUrl("127.0.0.1:8080"), "http://127.0.0.1:8080");
    assert.equal(normalizeBrowserUrl("localhost:3000/app"), "http://localhost:3000/app");
    assert.equal(normalizeBrowserUrl("example.org"), "https://example.org");
    assert.equal(normalizeBrowserUrl("about:blank"), "about:blank");
    for (const bad of [
      "file:///etc/passwd",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "view-source:https://example.org",
      "blob:https://example.org/123",
      "filesystem:https://example.org/temporary/",
    ]) {
      assert.throws(() => normalizeBrowserUrl(bad), /Disallowed URL scheme/);
      assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "Bad URL", initialUrl: bad }).success, false);
    }
    assert.equal(isValidProfileDirectory("Default"), true);
    assert.equal(isValidProfileDirectory("Profile 1"), true);
    for (const badProfile of ["../escape", "a/b", "a\\b", ".hidden", "foo..bar"]) {
      assert.equal(isValidProfileDirectory(badProfile), false);
      assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "Bad Prof", profileDirectory: badProfile }).success, false);
    }
    await assert.rejects(() => resolveBrowserExecutable("/bin/sh", {}), /not an allowed discovered browser/);
    const launchArgs = (env: Record<string, string> = {}, logger?: { warn: (m: string) => void }) =>
      buildManagedChromeLaunchArgs({ userDataDir: "/tmp/ud", viewportWidth: 1280, viewportHeight: 720, platform: "linux", env, logger });
    const linuxDefault = launchArgs();
    assert.equal(linuxDefault.includes("--remote-allow-origins=*"), false);
    assert.ok(linuxDefault.includes("--remote-debugging-address=127.0.0.1"));
    assert.equal(linuxDefault.includes("--no-sandbox"), shouldDisableChromeSandbox("linux", {}).disable);
    const linuxForcedSandbox = launchArgs({ ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" });
    assert.equal(linuxForcedSandbox.includes("--no-sandbox"), false);
    const warned: string[] = [];
    const linuxOptIn = launchArgs({ ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" }, { warn: (m) => warned.push(m) });
    assert.ok(linuxOptIn.includes("--no-sandbox"));
    assert.equal(warned.length, 1);
    assert.deepEqual(shouldDisableChromeSandbox("darwin", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" }), { disable: false, reason: "non_linux" });
    assert.deepEqual(shouldDisableChromeSandbox("linux", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" }), { disable: true, reason: "env_override" });
    assert.deepEqual(shouldDisableChromeSandbox("linux", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1", ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" }), { disable: false, reason: "forced_on" });
    const linuxForced = launchArgs({ ANYSCREENDIVE_CHROME_NO_SANDBOX: "1", ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" });
    assert.equal(linuxForced.includes("--no-sandbox"), false);
    const parsed = BrowserInstanceConfigSchema.parse({ name: "Test Browser", viewportWidth: "1280", viewportHeight: "720", quality: "90", deviceScaleFactor: "1" });
    assert.equal(parsed.viewportWidth, 1280);
    assert.equal(parsed.deviceScaleFactor, 1);
    assert.equal(parsed.quality, 90);
    assert.equal(parsed.headless, true);
    assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "" }).success, false);
    assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "Bad DSF", deviceScaleFactor: 3 }).success, false);
    assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "Bad Quality", quality: 20 }).success, false);
    assert.equal(BrowserInstanceConfigSchema.safeParse({ name: "Bad Quality", quality: 101 }).success, false);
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
    png.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const view = new DataView(png.buffer);
    view.setUint32(16, 640, false);
    view.setUint32(20, 480, false);
    assert.deepEqual(parseImageDimensions(png), { width: 640, height: 480 });
  });

  it("persists updated viewport dimensions via BrowserInstanceStore.updateViewport", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-store-"));
    try {
      const store = new BrowserInstanceStore(tmpDir);
      const created = await store.create(BrowserInstanceConfigSchema.parse({ name: "Persist VP" }), "/usr/bin/chrome");
      assert.equal(created.viewportWidth, 1920);
      assert.equal(created.viewportHeight, 1080);

      await store.updateViewport(created.id, 2560, 1440);
      const reloaded = await new BrowserInstanceStore(tmpDir).list();
      assert.equal(reloaded[0]?.viewportWidth, 2560);
      assert.equal(reloaded[0]?.viewportHeight, 1440);

      await store.updateViewport(created.id, 100, 9999);
      const clamped = await new BrowserInstanceStore(tmpDir).list();
      assert.equal(clamped[0]?.viewportWidth, 320);
      assert.equal(clamped[0]?.viewportHeight, 2160);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("discovers Playwright Chromium cache (blocking symlink escape), CHROME_PATH, and returns BROWSER_NOT_FOUND", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-pw-"));
    try {
      const cacheRoot = path.join(tmpDir, "ms-playwright");
      const revOld = path.join(cacheRoot, "chromium-1140", "chrome-linux64", "chrome");
      const revNew = path.join(cacheRoot, "chromium-1160", "chrome-linux", "chrome");
      const revEscapeDir = path.join(cacheRoot, "chromium-1200", "chrome-linux64");
      const outsideBin = path.join(tmpDir, "outside-chrome");
      const chromePathBin = path.join(tmpDir, "custom-chrome-path");
      await fs.mkdir(path.dirname(revOld), { recursive: true });
      await fs.mkdir(path.dirname(revNew), { recursive: true });
      await fs.mkdir(revEscapeDir, { recursive: true });
      await fs.writeFile(revOld, "");
      await fs.writeFile(revNew, "");
      await fs.writeFile(outsideBin, "");
      await fs.writeFile(chromePathBin, "");
      if (process.platform !== "win32") {
        await fs.symlink(outsideBin, path.join(revEscapeDir, "chrome"));
      }
      const env = { HOME: tmpDir, PLAYWRIGHT_BROWSERS_PATH: cacheRoot, CHROME_PATH: chromePathBin };
      const builds = await discoverBrowserBuilds({ env, platform: "linux" });
      const pwBuilds = builds.filter((b) => b.source === "playwright");
      assert.equal(pwBuilds.length, 2);
      assert.equal(pwBuilds[0]?.version, "r1160");
      assert.equal(pwBuilds[1]?.version, "r1140");
      assert.equal(pwBuilds[0]?.path, await fs.realpath(revNew));
      assert.equal(builds.find((b) => b.source === "chrome-path")?.path, path.resolve(chromePathBin));
      assert.equal(await resolveBrowserExecutable(chromePathBin, env), await fs.realpath(chromePathBin));

      await assert.rejects(
        () => resolveBrowserExecutable(undefined, { ANYSCREENDIVE_BROWSER_BIN: path.join(tmpDir, "missing-chrome") }),
        (err: unknown) =>
          err instanceof OspPluginError &&
          err.status === 503 &&
          err.errorCode === CORE_ERROR_CODES.BROWSER_NOT_FOUND &&
          /anyscreendive browser install/i.test(err.message),
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("session lifecycle discriminated union and resize guard", () => {
  it("transitions idle -> connecting -> attached -> closing -> closed with no illegal combos", () => {
    const startP = Promise.resolve();
    const closeP = Promise.resolve();
    const proc = { pid: 4242, proc: { id: "p" }, ownership: "owned" as const };
    const client = { id: "c" };
    const stack = { id: "s" };

    let state: SessionLifecycleState<typeof client, typeof stack, { id: string }> = { phase: "idle" };
    assert.deepEqual(patchAttached(state, { screencast: "running" }), state);
    state = beginConnecting(state, startP);
    assert.equal(state.phase, "connecting");
    assert.equal(state.process, null);
    state = setConnectingProcess(state, proc, 9222);
    assert.equal(state.phase === "connecting" && state.cdpPort, 9222);
    state = attachReady(state, { cdpPort: 9222, targetId: "tab-1", client, stack, process: proc });
    assert.equal(state.phase, "attached");
    assert.equal(state.phase === "attached" && state.screencast, "stopped");
    assert.equal(state.phase === "attached" && state.fetch, "disabled");
    assert.equal(state.phase === "attached" && state.pendingResizeGuard, null);

    const guard = { prevWidth: 1920, prevHeight: 1080, expiresAtMs: 5_000 };
    state = patchAttached(state, { screencast: "running", fetch: "enabled", pendingResizeGuard: guard });
    assert.equal(state.phase === "attached" && state.screencast, "running");
    assert.equal(state.phase === "attached" && state.fetch, "enabled");

    // Re-attaching resets transient sub-states.
    state = attachReady(state, { cdpPort: 9222, targetId: "tab-2", client, stack, process: proc });
    assert.equal(state.phase === "attached" && state.targetId, "tab-2");
    assert.equal(state.phase === "attached" && state.screencast, "stopped");
    assert.equal(state.phase === "attached" && state.fetch, "disabled");

    const closing = beginClosing(state, closeP);
    assert.equal(closing.nextState.phase, "closing");
    assert.equal(closing.stackToDispose, stack);
    assert.equal(closing.processToHandle, proc);

    // Once closing or closed, transitions cannot re-open the session.
    assert.equal(beginClosing(closing.nextState, Promise.resolve()).nextState, closing.nextState);
    assert.equal(releaseToIdle(closing.nextState), closing.nextState);
    assert.equal(beginConnecting(closing.nextState, Promise.resolve()), closing.nextState);

    state = finishClosed(closing.nextState);
    assert.equal(state.phase, "closed");
    assert.equal(beginConnecting(state, Promise.resolve()), state);
    assert.equal(attachReady(state, { cdpPort: 9222, targetId: "tab-3", client, stack, process: proc }), state);
  });

  it("drops stale pre-resize frames only until new dimensions arrive or guard expires", () => {
    const guard = { prevWidth: 1920, prevHeight: 1080, expiresAtMs: 2_000 };
    const stale = evaluateResizeGuard(guard, { width: 1920, height: 1080 }, 1_500);
    assert.equal(stale.drop, true);
    assert.equal(stale.nextGuard, guard);

    const fresh = evaluateResizeGuard(guard, { width: 2560, height: 1440 }, 1_500);
    assert.equal(fresh.drop, false);
    assert.equal(fresh.nextGuard, null);

    const expired = evaluateResizeGuard(guard, { width: 1920, height: 1080 }, 2_000);
    assert.equal(expired.drop, false);
    assert.equal(expired.nextGuard, null);
  });
});

describe("page text slicing and scroll-aware frame cache validity", () => {
  it("normalizes line endings and slices bounded chunks with offsets", () => {
    const cases: Array<[string, number, number, { text: string; totalChars: number; offset: number; truncated: boolean; nextOffset: number }]> = [
      ["a\r\nb\rc", 0, 2, { text: "a\n", totalChars: 5, offset: 0, truncated: true, nextOffset: 2 }],
      ["a\r\nb\rc", 2, 10, { text: "b\nc", totalChars: 5, offset: 2, truncated: false, nextOffset: 5 }],
      ["abcdef", 0, 6, { text: "abcdef", totalChars: 6, offset: 0, truncated: false, nextOffset: 6 }],
      ["abcdef", 10, 4, { text: "", totalChars: 6, offset: 10, truncated: false, nextOffset: 10 }],
      ["abc", -5, 0, { text: "a", totalChars: 3, offset: 0, truncated: true, nextOffset: 1 }],
    ];
    for (const [input, offset, maxChars, expected] of cases) {
      assert.deepEqual(slicePageText(input, offset, maxChars), expected);
    }
    assert.equal(slicePageText("", 0, DEFAULT_PAGE_TEXT_MAX_CHARS).totalChars, 0);
  });

  it("rejects cached frames when viewport scroll offset changes", () => {
    const cachedFrame = (overrides: Partial<CachedJpegFrame> = {}): CachedJpegFrame => ({
      buf: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      atMs: 1,
      width: 2560,
      height: 1440,
      generation: 1,
      url: "https://example.org/",
      scrollX: 0,
      scrollY: 0,
      ...overrides,
    });
    const expected = { generation: 1, url: "https://example.org/", frameWidth: 2560, frameHeight: 1440, scrollX: 0, scrollY: 0 };
    assert.equal(isCachedJpegFrameValid(cachedFrame(), expected), true);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollY: 420 }), expected), false);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollX: 40 }), expected), false);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollY: 420 }), { ...expected, scrollY: 420 }), true);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollX: 0.2, scrollY: 0 }), expected), true);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollX: undefined, scrollY: undefined }), expected), false);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ scrollX: undefined, scrollY: undefined }), {
        generation: 1,
        url: "https://example.org/",
        frameWidth: 2560,
        frameHeight: 1440,
      }),
      true,
    );
    // Stream cache validates canonical DIP dims and ignores scroll; screenshot cache requires scroll.
    assert.equal(
      isCachedJpegFrameValid(cachedFrame({ width: 1920, height: 1080, scrollX: undefined, scrollY: undefined }), {
        generation: 1,
        url: "https://example.org/",
        frameWidth: 1920,
        frameHeight: 1080,
      }),
      true,
    );
    assert.equal(
      isCachedJpegFrameValid(cachedFrame({ width: 2560, height: 1440, scrollY: 420 }), {
        generation: 1,
        url: "https://example.org/",
        frameWidth: 1920,
        frameHeight: 1080,
      }),
      false,
    );
    assert.equal(isCachedJpegFrameValid(null, expected), false);
    assert.equal(isScreenshotDimensionMatch({ width: 2558, height: 1441 }, 2560, 1440), true);
    assert.equal(isScreenshotDimensionMatch({ width: 2557, height: 1440 }, 2560, 1440), false);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ width: 2559, height: 1441 }), { ...expected, dimensionTolerancePx: 2 }), true);
    assert.equal(isCachedJpegFrameValid(cachedFrame({ width: 2559, height: 1440 }), expected), false);
    const net = new WebNetworkState();
    net.recordDialog({ type: "alert", message: "Saved!", handledAt: 123, accepted: true });
    const diag = buildPageDiagnosticsPayload({ href: "https://example.org/", ready: "complete", len: 10, links: 1, title: "T" }, net, "https://example.org/", 1);
    assert.equal(diag.dialogsCount, 1);
    assert.deepEqual(diag.dialogs, [{ type: "alert", message: "Saved!", handledAt: 123, accepted: true }]);
    net.clearAll();
    assert.equal(net.dialogs.length, 0);
  });

  it("normalizes form-control facts defensively and strips password/hidden values", () => {
    const normalized = normalizePageFormControls([
      { tag: "input", type: "text", name: "name", value: "Alpha", label: "Name" },
      { tag: "input", type: "password", name: "secret", value: "do-not-leak" },
      { tag: "input", type: "hidden", name: "csrf", value: "hidden-token" },
      { tag: "input", type: "radio", name: "choice", value: "20", checked: true, label: "Choice" },
      { tag: "select", value: "b", selectedText: "Option B" },
      { tag: "div", role: "checkbox", checked: false, value: "x".repeat(400) },
      { tag: "", value: "ignored" },
      null,
    ]);
    assert.deepEqual(normalized, [
      { tag: "input", type: "text", name: "name", label: "Name", value: "Alpha" },
      { tag: "input", type: "password", name: "secret" },
      { tag: "input", type: "hidden", name: "csrf" },
      { tag: "input", type: "radio", name: "choice", label: "Choice", value: "20", checked: true },
      { tag: "select", value: "b", selectedText: "Option B" },
      { tag: "div", role: "checkbox", value: "x".repeat(200), checked: false },
    ]);
  });

  it("normalizes bounded select options and compacts page-text controls within JSON budget", () => {
    const rawOptions = Array.from({ length: 30 }, (_, i) => ({
      text: i === 1 ? `  Long ${"x".repeat(80)}  ` : `Option ${i}`,
      value: `opt-${i}`,
      selected: i === 2,
      disabled: i === 3,
    }));
    const normalized = normalizePageFormControls([
      { tag: "select", name: "pick", value: "opt-2", selectedText: "Option 2", options: rawOptions, optionsTruncated: false },
      { tag: "input", type: "password", value: "secret" },
    ]);
    const select = normalized[0]!;
    assert.equal(select.selectedText, "Option 2");
    assert.equal(select.options?.length, MAX_PAGE_SELECT_OPTIONS);
    assert.equal(select.optionsTruncated, true);
    assert.equal(select.options?.[1]?.text.length, MAX_PAGE_SELECT_OPTION_TEXT_CHARS);
    assert.deepEqual(select.options?.[2], { text: "Option 2", value: "opt-2", selected: true });
    assert.deepEqual(select.options?.[3], { text: "Option 3", value: "opt-3", disabled: true });
    assert.equal(JSON.stringify(normalized).includes("secret"), false);

    const many = Array.from({ length: 80 }, (_, i) => ({
      tag: "input",
      type: "text",
      name: `field_${i}`,
      label: `Field number ${i}`,
      value: "v".repeat(120),
    }));
    const compact = compactPageFormControlsForText(many, false, DEFAULT_PAGE_TEXT_CONTROL_LIMIT, MAX_PAGE_TEXT_CONTROLS_JSON_CHARS);
    assert.ok(compact.controls.length > 0 && compact.controls.length <= DEFAULT_PAGE_TEXT_CONTROL_LIMIT);
    assert.equal(compact.truncated, true);
    assert.ok(JSON.stringify(compact.controls).length <= MAX_PAGE_TEXT_CONTROLS_JSON_CHARS);
    assert.equal(JSON.stringify(compact.controls).includes('""'), false);
    const manyShort = Array.from({ length: 80 }, (_, i) => ({ tag: "input", name: `f${i}`, value: "v" }));
    const capped = compactPageFormControlsForText(manyShort, false, DEFAULT_PAGE_TEXT_CONTROL_LIMIT, MAX_PAGE_TEXT_CONTROLS_JSON_CHARS);
    assert.equal(capped.controls.length, DEFAULT_PAGE_TEXT_CONTROL_LIMIT);
    assert.equal(capped.truncated, true);
    assert.ok(JSON.stringify(capped.controls).length <= MAX_PAGE_TEXT_CONTROLS_JSON_CHARS);
    const tight = compactPageFormControlsForText(many, false, DEFAULT_PAGE_TEXT_CONTROL_LIMIT, 300);
    assert.ok(JSON.stringify(tight.controls).length <= 300);
    assert.equal(tight.truncated, true);
    const noisy = [
      ...Array.from({ length: 20 }, (_, i) => ({ tag: "input", type: "checkbox", name: "row[]", value: String(i), checked: false })),
      { tag: "select", name: "status", label: "Status", value: "open", selectedText: "Open" },
      { tag: "input", type: "text", name: "from", label: "From", value: "5/1/2022" },
    ];
    const prioritized = compactPageFormControlsForText(noisy, false, DEFAULT_PAGE_TEXT_CONTROL_LIMIT, MAX_PAGE_TEXT_CONTROLS_JSON_CHARS);
    assert.equal(prioritized.truncated, true);
    assert.deepEqual(prioritized.controls.slice(0, 2).map((c) => c.name), ["status", "from"]);
    assert.equal(prioritized.controls.filter((c) => c.name === "row[]").length, 3);
  });

  it("always resolves reload to the current URL regardless of stale or empty url", () => {
    assert.equal(resolveNavigateTargetUrl("about:blank", "https://example.org/page", true), "https://example.org/page");
    assert.equal(resolveNavigateTargetUrl("", "https://example.org/page", true), "https://example.org/page");
    assert.equal(resolveNavigateTargetUrl("https://other.example/", "https://example.org/page", true), "https://example.org/page");
    assert.equal(resolveNavigateTargetUrl("example.org/next", "https://example.org/page", false), "https://example.org/next");
    assert.equal(resolveNavigateTargetUrl("", "https://example.org/page", false), "https://example.org/page");
  });
});

describe("locate_elements observation summary", () => {
  it("includes concise value/selectedText state without bloating the summary", async () => {
    const elements = [
      { tag: "select", text: "Period", cx: 10, cy: 20, nx: 0.1, ny: 0.2, fx: 100, fy: 200, w: 80, h: 24, disabled: false, value: "day", selectedText: "Day" },
      { tag: "input", text: "From", cx: 11, cy: 21, nx: 0.1, ny: 0.2, fx: 110, fy: 210, w: 80, h: 24, disabled: false, value: "5/1/2022" },
    ];
    const session = { currentGeneration: 1, locateElements: async () => elements };
    const res = await executeChromeTool(
      session as unknown as Parameters<typeof executeChromeTool>[0],
      "locate_elements",
      { tag: "select" },
    );
    assert.equal(res.ok, true, res.error ?? res.summary);
    assert.match(res.summary, /select "Period" @\(100,200\) value="day" selected="Day"/);
    assert.match(res.summary, /input "From" @\(110,210\) value="5\/1\/2022"/);

    const many = Array.from({ length: 24 }, (_, i) => ({
      ...elements[0]!,
      text: `Control number ${i} ${"x".repeat(60)}`,
      value: `v${i}${"y".repeat(80)}`,
      selectedText: `Selected ${i} ${"z".repeat(80)}`,
    }));
    const capped = await executeChromeTool(
      { currentGeneration: 1, locateElements: async () => many } as unknown as Parameters<typeof executeChromeTool>[0],
      "locate_elements",
      { tag: "select" },
    );
    assert.equal(capped.ok, true);
    assert.ok(capped.summary.length <= 400, `summary too long: ${capped.summary.length}`);
    assert.match(capped.summary, /value="/);
  });
});
