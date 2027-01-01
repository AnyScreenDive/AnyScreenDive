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
  computeScreencastSize,
  mapBinaryKeycodeToEvent,
  mapDeviceInputToCdp,
  mapNormalizedToCssPoint,
  resolveLocateQueryCoords,
} from "../src/input-map.ts";
import { buildLocateElementsJs } from "../src/dom-helpers.ts";
import { CHROME_CDP_PROMPT_INSTRUCTIONS, CHROME_TOOL_SPECS } from "../src/tools.ts";
import { parseImageDimensions } from "../src/jpeg-size.ts";
import { buildManagedChromeLaunchArgs, hasExactUserDataDirArg, parseSingletonLockTarget, shouldDisableChromeSandbox } from "../src/process-safety.ts";

describe("input mapping", () => {
  it("maps pointer, hover, scroll, text, modifiers, system_key, and clipboard to CDP commands", () => {
    assert.deepEqual(mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.25, button: "right" }, 1000, 800), [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 500, y: 200, button: "right", buttons: 2, clickCount: 1, modifiers: 0 } },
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
    const editCases: Array<[string, Array<"ctrl" | "meta" | "shift" | "alt">, string[] | undefined]> = [
      ["a", ["meta"], ["selectAll"]],
      ["c", ["meta"], ["copy"]],
      ["x", ["meta"], ["cut"]],
      ["v", ["meta"], ["paste"]],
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

  it("maps normalized [0, 1] coords strictly to CSS logical pixels even at deviceScaleFactor=2", () => {
    const parsed = BrowserInstanceConfigSchema.parse({ name: "Retina", viewportWidth: 1920, viewportHeight: 1080, deviceScaleFactor: 2 });
    assert.equal(parsed.deviceScaleFactor, 2);
    assert.equal(parsed.quality, 85);
    assert.deepEqual(mapNormalizedToCssPoint(0.5, 0.25, parsed.viewportWidth, parsed.viewportHeight), { x: 960, y: 270 });
    const click = mapDeviceInputToCdp({ type: "pointer", action: "down", x: 0.5, y: 0.5, button: "left" }, 1920, 1080);
    assert.deepEqual(click, [
      { kind: "cdp", method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 960, y: 540, button: "left", buttons: 1, clickCount: 1, modifiers: 0 } },
    ]);
    assert.deepEqual(computeScreencastSize(1920, 1080, 2), { maxWidth: 2560, maxHeight: 1440 });
    assert.deepEqual(computeScreencastSize(1920, 1080, 1), { maxWidth: 1920, maxHeight: 1080 });
    assert.deepEqual(computeScreencastSize(1280, 720, 2), { maxWidth: 2560, maxHeight: 1440 });
    assert.deepEqual(clampViewportSize(100, 9000), { width: 320, height: 2160 });
    assert.deepEqual(
      resolveLocateQueryCoords({ x: 0.5, y: 0.25, radius: 0.1, viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440 }),
      { cssX: 960, cssY: 270, cssRadius: 192, resolvedSpace: "normalized" },
    );
    assert.deepEqual(
      resolveLocateQueryCoords({ x: 1280, y: 720, radius: 160, viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440, coordSpace: "frame" }),
      { cssX: 960, cssY: 540, cssRadius: 120, resolvedSpace: "frame" },
    );
    assert.deepEqual(
      resolveLocateQueryCoords({ x: 2560, y: 1440, radius: 200, viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440 }),
      { cssX: 1920, cssY: 1080, cssRadius: 150, resolvedSpace: "frame" },
    );
    const fromModelShot = resolveLocateQueryCoords({
      x: 735,
      y: 413.5,
      radius: 147,
      viewportWidth: 1920,
      viewportHeight: 1080,
      frameWidth: 2560,
      frameHeight: 1440,
      screenSize: { width: 1470, height: 827 },
    });
    assert.equal(fromModelShot.resolvedSpace, "frame");
    assert.ok(Math.abs(fromModelShot.cssX - 960) < 0.01);
    assert.ok(Math.abs(fromModelShot.cssY - 540) < 0.01);
    assert.ok(Math.abs(fromModelShot.cssRadius - 192) < 0.2);
    assert.deepEqual(
      resolveLocateQueryCoords({
        x: 735,
        y: 413.5,
        radius: 147,
        viewportWidth: 1920,
        viewportHeight: 1080,
        frameWidth: 2560,
        frameHeight: 1440,
        screenSize: { width: 1470, height: 827 },
        coordSpace: "css",
      }),
      { cssX: 735, cssY: 413.5, cssRadius: 147, resolvedSpace: "css" },
    );
    // Pixel (1, 1) must not be misguessed as normalized bottom-right.
    assert.deepEqual(
      resolveLocateQueryCoords({ x: 1, y: 1, radius: 40, viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440 }),
      { cssX: 1, cssY: 1, cssRadius: 40, resolvedSpace: "css" },
    );
    assert.equal(
      resolveLocateQueryCoords({ x: 1, y: 1, radius: 40, viewportWidth: 1920, viewportHeight: 1080, frameWidth: 2560, frameHeight: 1440, screenSize: { width: 1470, height: 827 } }).resolvedSpace,
      "frame",
    );
    const initUrlProp = INSTANCE_CONFIG_JSON_SCHEMA.properties.initialUrl;
    assert.ok(initUrlProp && initUrlProp.type === "string" && initUrlProp.format === undefined);
    assert.ok(CHROME_CDP_PROMPT_INSTRUCTIONS.includes("locate_elements"));
    assert.equal(CHROME_TOOL_SPECS.length, 19);
    for (const tool of CHROME_TOOL_SPECS) {
      assert.equal(tool.params.type, "object");
      assert.equal(typeof tool.params.properties, "object");
    }
    assert.ok(CHROME_TOOL_SPECS.some((t) => t.name === "clear_network_log"));
    assert.ok(CHROME_TOOL_SPECS.some((t) => t.name === "seed_storage"));
    const locateJs = buildLocateElementsJs({ query: "PAY-42", hasXY: false, cssX: -1, cssY: -1, cssRadius: 200, scaleX: 1, scaleY: 1, limit: 8 });
    for (const tag of ["strong", "em", "p", "code", "h1", "h6", "footer", "mark", "summary"]) {
      assert.ok(locateJs.includes(tag), `LOCATE_SEL missing ${tag}`);
    }
    assert.ok(locateJs.includes("ch.matches(LOCATE_SEL)"));
    assert.ok(locateJs.includes("shadowRoot"));
    assert.ok(locateJs.includes("IFRAME"));
    assert.ok(locateJs.includes("inert"));
    assert.ok(locateJs.includes("aria-hidden"));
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
    const linuxDefault = buildManagedChromeLaunchArgs({
      userDataDir: "/tmp/ud",
      viewportWidth: 1280,
      viewportHeight: 720,
      platform: "linux",
      env: {},
    });
    assert.equal(linuxDefault.includes("--remote-allow-origins=*"), false);
    assert.ok(linuxDefault.includes("--remote-debugging-address=127.0.0.1"));
    assert.equal(linuxDefault.includes("--no-sandbox"), shouldDisableChromeSandbox("linux", {}).disable);
    const linuxForcedSandbox = buildManagedChromeLaunchArgs({
      userDataDir: "/tmp/ud",
      viewportWidth: 1280,
      viewportHeight: 720,
      platform: "linux",
      env: { ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" },
    });
    assert.equal(linuxForcedSandbox.includes("--no-sandbox"), false);
    const warned: string[] = [];
    const linuxOptIn = buildManagedChromeLaunchArgs({
      userDataDir: "/tmp/ud",
      viewportWidth: 1280,
      viewportHeight: 720,
      platform: "linux",
      env: { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" },
      logger: { warn: (m) => warned.push(m) },
    });
    assert.ok(linuxOptIn.includes("--no-sandbox"));
    assert.equal(warned.length, 1);
    assert.deepEqual(shouldDisableChromeSandbox("darwin", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" }), {
      disable: false,
      reason: "non_linux",
    });
    assert.deepEqual(shouldDisableChromeSandbox("linux", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1" }), {
      disable: true,
      reason: "env_override",
    });
    assert.deepEqual(
      shouldDisableChromeSandbox("linux", { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1", ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" }),
      { disable: false, reason: "forced_on" },
    );
    const linuxForced = buildManagedChromeLaunchArgs({
      userDataDir: "/tmp/ud",
      viewportWidth: 1280,
      viewportHeight: 720,
      platform: "linux",
      env: { ANYSCREENDIVE_CHROME_NO_SANDBOX: "1", ANYSCREENDIVE_CHROME_FORCE_SANDBOX: "1" },
    });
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
