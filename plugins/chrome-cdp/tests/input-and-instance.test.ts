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
  computeScreenshotTargetSize,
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
import { buildPageDiagnosticsPayload, isScreenshotDimensionMatch, MAX_RECENT_OPENED_TABS, recordOpenedTab, resolveNavigateTargetUrl, type OpenedTabSummary } from "../src/cdp-targets.ts";
import { MAX_UPLOAD_FILE_BYTES, resolveSandboxedUploadFiles } from "../src/cdp-upload.ts";
import { WebNetworkState } from "../src/web-network.ts";
import { CHROME_CDP_PROMPT_INSTRUCTIONS, CHROME_TOOL_SPECS, executeChromeTool } from "../src/tools.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";
import { buildManagedChromeLaunchArgs, hasExactUserDataDirArg, listSystemProcesses, mergeChromeDisableFeatures, parseLinuxProcStat, parseSingletonLockTarget, readProcessRowByPid, shouldDisableChromeSandbox } from "../src/process-safety.ts";

describe("input mapping", () => {
  it("maps pointer, hover, scroll, text, modifiers, system_key, and clipboard to CDP commands", () => {
    const map = (ev: Parameters<typeof mapDeviceInputToCdp>[0], w = 1000, h = 800) => mapDeviceInputToCdp(ev, w, h);
    assert.deepEqual(map({ type: "pointer", action: "down", x: 0.5, y: 0.25, button: "right" }), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "right", buttons: 2, clickCount: 1, modifiers: 0 } }]);
    assert.deepEqual(map({ type: "pointer", action: "down", x: 0.5, y: 0.25, modifiers: ["ctrl", "shift"] } as Parameters<typeof mapDeviceInputToCdp>[0]), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "left", buttons: 1, clickCount: 1, modifiers: 10 } }]);
    assert.deepEqual(map({ type: "pointer", action: "hover", x: 0.5, y: 0.25, modifiers: ["meta"] } as Parameters<typeof mapDeviceInputToCdp>[0]), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 500, y: 200, button: "none", modifiers: 4 } }]);
    assert.deepEqual(map({ type: "pointer", action: "hover", x: 1.5, y: -0.2 }), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 1000, y: 0, button: "none", modifiers: 0 } }]);
    assert.deepEqual(map({ type: "scroll", x: 0.5, y: 0.5, deltaX: 10.9, deltaY: 120.7 }), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x: 500, y: 400, deltaX: 10, deltaY: 120 } }]);
    assert.deepEqual(map({ type: "scroll", x: 0.5, y: 0.5, deltaX: 0, deltaY: 0 }), []);
    const keyPress = map({ type: "key", key: "k", modifiers: ["ctrl", "shift"] });
    assert.equal(keyPress.length, 2);
    assert.equal(keyPress[0]?.kind === "cdp" && keyPress[0].params.modifiers, 10);
    assert.equal(keyPress[0]?.kind === "cdp" && "text" in keyPress[0].params, false);
    for (const [k, mods, expected] of [["z", ["meta"], ["undo"]], ["z", ["meta", "shift"], ["redo"]], ["y", ["ctrl"], ["redo"]], ["a", ["ctrl", "alt"], undefined]] as const) {
      const mapped = map({ type: "key", key: k, action: "down", modifiers: [...mods] });
      assert.deepEqual(mapped[0]?.kind === "cdp" ? mapped[0].params.commands : undefined, expected);
    }
    assert.deepEqual(map({ type: "system_key", key: "back" }), [{ kind: "history_back" }]);
    assert.deepEqual(map({ type: "system_key", key: "forward" } as unknown as Parameters<typeof mapDeviceInputToCdp>[0]), [{ kind: "history_forward" }]);
    assert.deepEqual(map({ type: "clipboard", text: "hi", paste: true }), [{ kind: "clipboard", text: "hi", paste: true }]);
    assert.deepEqual(map({ type: "clipboard", text: "hi", paste: false }), [{ kind: "clipboard", text: "hi", paste: false }]);
    assert.deepEqual(mapBinaryKeycodeToEvent(66), { type: "system_key", key: "enter" });
    assert.deepEqual(map({ type: "resize", width: 2560, height: 1440 }, 1920, 1080), [{ kind: "resize", width: 2560, height: 1440 }]);
    assert.deepEqual(map({ type: "wait", durationMs: 250 }, 1920, 1080), [{ kind: "wait", durationMs: 250 }]);
  });

  it("normalizes standard key aliases and editing shortcuts to CDP key events", () => {
    const aliasCases: Array<[string, string, number]> = [
      ["up", "ArrowUp", 38], ["arrow_up", "ArrowUp", 38], ["ArrowUp", "ArrowUp", 38],
      ["down", "ArrowDown", 40], ["arrow_down", "ArrowDown", 40], ["ArrowDown", "ArrowDown", 40],
      ["left", "ArrowLeft", 37], ["arrow_left", "ArrowLeft", 37], ["ArrowLeft", "ArrowLeft", 37],
      ["right", "ArrowRight", 39], ["arrow_right", "ArrowRight", 39], ["ArrowRight", "ArrowRight", 39],
      ["tab", "Tab", 9], ["home", "Home", 36], ["End", "End", 35], ["PageUp", "PageUp", 33],
      ["page_down", "PageDown", 34], ["esc", "Escape", 27], ["escape", "Escape", 27],
      ["enter", "Enter", 13], ["bksp", "Backspace", 8], ["del", "Delete", 46],
    ];
    for (const [raw, key, vk] of aliasCases) {
      assert.equal(normalizeKeyName(raw), key);
      const [down] = mapDeviceInputToCdp({ type: "key", key: raw, action: "down" }, 1000, 800);
      assert.equal(down?.kind === "cdp" && down.method, "Input.dispatchKeyEvent");
      const p = down?.kind === "cdp" ? down.params : {};
      assert.deepEqual([p.key, p.code, p.windowsVirtualKeyCode], [key, key, vk]);
    }
    assert.equal(normalizeKeyName(" "), "Space");
    for (const mod of ["ctrl", "meta"] as const) {
      const mask = mod === "ctrl" ? 2 : 4;
      for (const [k, commands] of [["a", ["selectAll"]], ["c", ["copy"]], ["v", ["paste"]], ["x", ["cut"]]] as const) {
        const p = mapDeviceInputToCdp({ type: "key", key: k, action: "down", modifiers: [mod] }, 1000, 800)[0];
        const params = p?.kind === "cdp" ? p.params : {};
        assert.deepEqual([params.key, params.code, params.windowsVirtualKeyCode, params.modifiers, params.commands], [k, `Key${k.toUpperCase()}`, k.toUpperCase().charCodeAt(0), mask, [...commands]]);
      }
    }
    assert.equal(modifiersBitmask(["ctrl", "shift"]), 10);
    assert.equal(modifiersBitmask(["meta"]), 4);
    assert.deepEqual(mapDeviceInputToCdp({ type: "system_key", key: "home" }, 1000, 800)[0], { kind: "cdp", method: "Input.dispatchKeyEvent", params: { type: "keyDown", key: "Home", modifiers: 0, code: "Home", windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 } });
    assert.deepEqual([mapBinaryKeycodeToEvent(19), mapBinaryKeycodeToEvent(61), mapBinaryKeycodeToEvent(3)], [{ type: "key", key: "ArrowUp" }, { type: "key", key: "Tab" }, { type: "system_key", key: "home" }]);
  });

  it("maps normalized [0, 1] coords strictly to CSS logical pixels even at deviceScaleFactor=2", () => {
    const parsed = BrowserInstanceConfigSchema.parse({ name: "Retina", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    assert.deepEqual([parsed.deviceScaleFactor, parsed.quality], [2, 85]);
    assert.deepEqual(mapNormalizedToCssPoint(0.5, 0.25, parsed.viewportWidth, parsed.viewportHeight), { x: 960, y: 270 });
    assert.deepEqual(mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" }, 1920, 1080), [{ kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 960, y: 540, button: "left", buttons: 1, clickCount: 1, modifiers: 0 } }]);
    for (const [w, h, ew, eh] of [[1920, 1080, 1920, 1080], [1280, 720, 1280, 720], [1440, 900, 1440, 900], [1366, 768, 1366, 768], [1920, 1081, 1918, 1080], [2000, 1000, 1920, 960], [2560, 1440, 1920, 1080], [3840, 2160, 1920, 1080], [1000, 1900, 568, 1079]] as const) {
      assert.deepEqual(computeStreamFrameSize(w, h), { width: ew, height: eh });
    }
    for (const [w, h, dsf, ew, eh] of [[1920, 1080, 2, 2560, 1440], [1280, 720, 2, 2560, 1440], [1440, 900, 2, 2304, 1440], [1366, 768, 2, 2559, 1439], [3000, 1000, 1, 2559, 853]] as const) {
      assert.deepEqual(computeScreenshotSize(w, h, dsf), { width: ew, height: eh });
    }
    assert.deepEqual(computeScreencastSize(1920, 1080, 2), { maxWidth: 2560, maxHeight: 1440 });
    for (let w = 320; w <= 3840; w += 137) {
      for (let h = 240; h <= 2160; h += 193) {
        const stream = computeStreamFrameSize(w, h);
        assert.deepEqual(computeStreamFrameSize(stream.width, stream.height), stream);
        assert.ok(stream.width <= 1920 && stream.height <= 1080);
        for (const dsf of [1, 2]) {
          const shot = computeScreenshotSize(w, h, dsf);
          const physW = w * dsf, physH = h * dsf, scale = Math.min(1, shot.width / physW, shot.height / physH);
          assert.deepEqual([Math.round(physW * scale), Math.round(physH * scale)], [shot.width, shot.height]);
        }
      }
    }
    assert.deepEqual(clampViewportSize(100, 9000), { width: 320, height: 2160 });
    const resolve = (q: Partial<Parameters<typeof resolveLocateQueryCoords>[0]>) => resolveLocateQueryCoords({ viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440, ...q });
    assert.deepEqual(resolve({ x: 0.5, y: 0.25, radius: 0.1 }), { cssX: 960, cssY: 270, cssRadius: 192, resolvedSpace: "normalized" });
    assert.deepEqual(resolve({ x: 1280, y: 720, radius: 160, coordSpace: "frame" }), { cssX: 960, cssY: 540, cssRadius: 120, resolvedSpace: "frame" });
    assert.deepEqual(resolve({ x: 2560, y: 1440, radius: 200 }), { cssX: 1920, cssY: 1080, cssRadius: 150, resolvedSpace: "frame" });
    const fromShot = resolve({ x: 735, y: 413.5, radius: 147, screenSize: { width: 1470, height: 827 } });
    assert.equal(fromShot.resolvedSpace, "frame");
    assert.ok(Math.abs(fromShot.cssX - 960) < 0.01 && Math.abs(fromShot.cssY - 540) < 0.01 && Math.abs(fromShot.cssRadius - 192) < 0.2);
    assert.deepEqual(resolve({ x: 735, y: 413.5, radius: 147, screenSize: { width: 1470, height: 827 }, coordSpace: "css" }), { cssX: 735, cssY: 413.5, cssRadius: 147, resolvedSpace: "css" });
    assert.deepEqual(resolve({ x: 1, y: 1, radius: 40 }), { cssX: 1, cssY: 1, cssRadius: 40, resolvedSpace: "css" });
    assert.equal(resolve({ x: 1, y: 1, radius: 40, screenSize: { width: 1470, height: 827 } }).resolvedSpace, "frame");
    assert.ok(INSTANCE_CONFIG_JSON_SCHEMA.properties.initialUrl?.type === "string" && INSTANCE_CONFIG_JSON_SCHEMA.properties.initialUrl.format === undefined);
    assert.ok(CHROME_CDP_PROMPT_INSTRUCTIONS.trim().length > 0 && CHROME_TOOL_SPECS.length === 21);
    for (const tool of CHROME_TOOL_SPECS) assert.ok(tool.params.type === "object" && typeof tool.params.properties === "object" && typeof tool.writeAction === "boolean");
    const byName = (name: string) => CHROME_TOOL_SPECS.find((t) => t.name === name)!;
    for (const name of ["list_tabs", "http_count", "locate_elements", "page_diagnostics", "eval_console_errors", "get_page_text"]) assert.deepEqual([byName(name).readOnly, byName(name).writeAction], [true, false], name);
    for (const name of ["navigate", "back", "forward", "switch_tab", "new_tab", "close_tab", "resize_viewport", "reconnect", "clear_network_log"]) assert.equal(byName(name).writeAction, false, name);
    for (const name of ["set_http_mock", "clear_http_mock", "set_cookies", "seed_storage", "set_headers", "set_file_input"]) assert.deepEqual([byName(name).readOnly, byName(name).writeAction], [false, true], name);
    const ptProps = byName("get_page_text").params.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual([byName("get_page_text").idempotent, ptProps.offset?.default, ptProps.maxChars?.default, ptProps.maxChars?.maximum], [true, 0, 4000, 16000]);
    assert.ok(ptProps.selector && ptProps.includeControls && (byName("locate_elements").params.properties as Record<string, unknown>).tag);
    const locateJs = buildLocateElementsJs({ query: "PAY-42", hasXY: false, cssX: -1, cssY: -1, cssRadius: 200, scaleX: 1, scaleY: 1, limit: 8 });
    for (const tok of ["strong", "em", "p", "code", "h1", "h6", "footer", "mark", "summary", "ch.matches(LOCATE_SEL)", "shadowRoot", "IFRAME", "inert", "aria-hidden", "inClip", "MAX_IFRAME_DEPTH", "lbl.slice(0,120)"]) assert.ok(locateJs.includes(tok), `missing ${tok}`);
    const tagLocateJs = buildLocateElementsJs({ query: "", tag: "select", hasXY: false, cssX: -1, cssY: -1, cssRadius: 200, scaleX: 1, scaleY: 1, limit: 8 });
    assert.ok(tagLocateJs.includes('tagFilter = "select"') && tagLocateJs.includes("selectedText"));
    assert.equal(byName("navigate").params.required, undefined);
    assert.ok((byName("navigate").params.properties as Record<string, unknown>).reload && (byName("navigate").params.properties as Record<string, unknown>).url);
    assert.deepEqual([byName("locate_elements").acceptsScreenSize, byName("locate_elements").diagnosticRole], [true, "dom_locate"]);
    assert.deepEqual([byName("set_cookies").webFixtureRole, byName("seed_storage").webFixtureRole, byName("set_headers").webFixtureRole, byName("set_http_mock").webFixtureRole], ["cookies", "storage", "headers", "http_mock"]);
    assert.deepEqual(byName("set_http_mock").params.required, ["rules"]);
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
    assert.ok(linuxDefault.includes("--overscroll-history-navigation=0"));
    const disableFlags = linuxDefault.filter((a) => a.startsWith("--disable-features="));
    assert.equal(disableFlags.length, 1);
    assert.ok(disableFlags[0]!.slice("--disable-features=".length).split(",").includes("OverscrollHistoryNavigation"));
    assert.equal(linuxDefault.at(-1), "about:blank");
    assert.deepEqual(
      mergeChromeDisableFeatures(["--a", "--disable-features=Foo,Bar", "--disable-features=Bar,Baz"], ["OverscrollHistoryNavigation", "Foo"]),
      ["--a", "--disable-features=Foo,Bar,Baz,OverscrollHistoryNavigation"],
    );
    assert.deepEqual(computeScreenshotTargetSize(2560, 1440, 1280), { width: 1280, height: 720 });
    assert.deepEqual(computeScreenshotTargetSize(2560, 1440, 4096), { width: 2560, height: 1440 });
    assert.deepEqual(computeScreenshotTargetSize(2560, 1440), { width: 2560, height: 1440 });
    const cachedQ85: CachedJpegFrame = { buf: new Uint8Array([1]), atMs: 100, width: 1280, height: 720, generation: 1, url: "http://a", quality: 85 };
    assert.equal(isCachedJpegFrameValid(cachedQ85, { generation: 1, url: "http://a", frameWidth: 1280, frameHeight: 720, quality: 85 }), true);
    assert.equal(isCachedJpegFrameValid(cachedQ85, { generation: 1, url: "http://a", frameWidth: 1280, frameHeight: 720, quality: 60 }), false);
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

  it("matches exact --user-data-dir path boundaries, parses SingletonLock and /proc stat, and caches process list", async () => {
    assert.equal(hasExactUserDataDirArg("chrome --user-data-dir=/tmp/profile-1 --headless=new", "/tmp/profile-1"), true);
    assert.equal(hasExactUserDataDirArg("chrome --user-data-dir=/tmp/profile-10 --headless=new", "/tmp/profile-1"), false);
    assert.equal(parseSingletonLockTarget("MacBook.local-48219"), 48219);
    assert.equal(parseSingletonLockTarget("invalid"), null);
    assert.deepEqual(parseLinuxProcStat("42 (my (app) x) S 10 42 0 0"), { ppid: 10, pgid: 42 });
    assert.equal(parseLinuxProcStat("broken"), null);
    if (process.platform === "linux") {
      const selfRow = await readProcessRowByPid(process.pid, "linux");
      assert.equal(selfRow?.pid, process.pid);
      assert.ok((selfRow?.command ?? "").length > 0);
      assert.equal(await readProcessRowByPid(999_999_999, "linux"), null);
    }
    const [p1, p2] = await Promise.all([listSystemProcesses(), listSystemProcesses()]);
    assert.ok(Array.isArray(p1) && Array.isArray(p2) && p1.length > 0 && p2.length > 0);
    assert.ok(p1.some((r) => r.pid === process.pid));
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

  it("caches reads, coalesces concurrent mutations, and flushes BrowserInstanceStore durably", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-chrome-store-"));
    try {
      const store = new BrowserInstanceStore(tmpDir);
      const created = await store.create(BrowserInstanceConfigSchema.parse({ name: "Persist VP" }), "/usr/bin/chrome");
      assert.equal(created.viewportWidth, 1920);
      assert.equal(created.viewportHeight, 1080);

      // Remove on-disk file to prove list()/get() serve from in-memory cache without re-reading disk.
      await fs.rm(store.storageFilePath, { force: true });
      assert.equal((await store.get(created.id))?.id, created.id);
      assert.equal((await store.list()).length, 1);

      await Promise.all([
        store.updateViewport(created.id, 2560, 1440),
        store.updateLastURL(created.id, "https://example.org/a"),
      ]);
      const reloaded = await new BrowserInstanceStore(tmpDir).list();
      assert.deepEqual([reloaded[0]?.viewportWidth, reloaded[0]?.viewportHeight, reloaded[0]?.lastURL], [2560, 1440, "https://example.org/a"]);

      const pending = store.updateViewport(created.id, 100, 9999);
      await store.flush();
      await pending;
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
    let opened: OpenedTabSummary[] = [];
    for (let i = 0; i < MAX_RECENT_OPENED_TABS + 3; i += 1) {
      opened = recordOpenedTab(opened, { targetId: `t-${i}`, url: `https://example.org/${i}?q=${"x".repeat(220)}`, title: `Tab ${i} ${"T".repeat(120)}`, openerId: "root", openedAtMs: 100 + i }, true);
    }
    assert.equal(opened.length, MAX_RECENT_OPENED_TABS);
    opened = recordOpenedTab(opened, { targetId: `t-${MAX_RECENT_OPENED_TABS + 2}`, url: "https://example.org/final", title: "Final", openedAtMs: 999 }, false);
    const diag = buildPageDiagnosticsPayload({ href: "https://example.org/", ready: "complete", len: 10, links: 1, title: "T" }, net, "https://example.org/", 1, undefined, undefined, { openTabsCount: 14, recentOpenedTabs: opened });
    assert.equal(diag.dialogsCount, 1);
    assert.deepEqual(diag.dialogs, [{ type: "alert", message: "Saved!", handledAt: 123, accepted: true }]);
    assert.equal(diag.openTabsCount, 14);
    const recTabs = diag.recentOpenedTabs as OpenedTabSummary[];
    assert.equal(recTabs.length, 5);
    assert.equal(recTabs.at(-1)?.url, "https://example.org/final");
    assert.ok(recTabs[0]!.url.length <= 160 && recTabs[0]!.title.length <= 80 && JSON.stringify(diag).length < 4096);
    net.clearAll();
    assert.equal(net.dialogs.length, 0);
  });

  it("enforces upload sandbox boundaries and rejects >25 MiB sparse files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "asd-upload-sbx-"));
    const uploads = path.join(tmpDir, "uploads");
    try {
      await fs.mkdir(uploads, { recursive: true });
      const big = path.join(uploads, "huge.bin");
      const fh = await fs.open(big, "w");
      await fh.truncate(MAX_UPLOAD_FILE_BYTES + 1);
      await fh.close();
      await assert.rejects(() => resolveSandboxedUploadFiles(uploads, ["huge.bin"]), (e: unknown) => e instanceof OspPluginError && e.errorCode === "UPLOAD_FILE_TOO_LARGE" && e.status === 400);
      await fs.writeFile(path.join(tmpDir, "outside.txt"), "x");
      await fs.symlink(path.join(tmpDir, "outside.txt"), path.join(uploads, "esc.txt"));
      await fs.writeFile(path.join(uploads, ".env"), "SECRET=1");
      await fs.writeFile(path.join(uploads, "instances.json"), "[]");
      await fs.mkdir(path.join(uploads, "sub"), { recursive: true });
      for (const bad of ["../outside.txt", path.join(tmpDir, "outside.txt"), "esc.txt", ".env", "instances.json", "sub"]) {
        await assert.rejects(() => resolveSandboxedUploadFiles(uploads, [bad]), (e: unknown) => e instanceof OspPluginError && e.errorCode === "UPLOAD_PATH_FORBIDDEN" && e.status === 403, bad);
      }
      await assert.rejects(() => resolveSandboxedUploadFiles(uploads, ["missing.txt"]), (e: unknown) => e instanceof OspPluginError && e.errorCode === "UPLOAD_FILE_NOT_FOUND" && e.status === 404);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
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

    await assert.rejects(
      () => executeChromeTool(
        { currentGeneration: 1, navigate: async () => { throw new OspPluginError({ status: 504, errorCode: "PLUGIN_TIMEOUT", message: "boom", outcomeUnknown: true }); } } as unknown as Parameters<typeof executeChromeTool>[0],
        "navigate",
        { url: "https://example.org/" },
      ),
      (err: unknown) => err instanceof OspPluginError && err.status === 504 && err.errorCode === "PLUGIN_TIMEOUT" && err.outcomeUnknown === true,
    );
  });
});
