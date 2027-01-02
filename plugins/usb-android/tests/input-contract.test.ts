import assert from "node:assert/strict";
import test from "node:test";
import { OspPluginError, ToolkitSpecSchema } from "@anyscreendive/protocol";
import { AndroidKeyCode, AndroidKeyEventMeta, ScrcpyControlMessageSerializer } from "@yume-chan/scrcpy";
import { createScrcpyOptions } from "../src/framing.ts";
import {
  ANDROID_INPUT_ERROR_CODES,
  ANDROID_SCREENSHOT_ERROR_CODES,
  classifyScreencapOutput,
  inputDispatchError,
  serializeClipboardPacket,
  unsupportedKeyError,
} from "../src/input.ts";
import { mapSystemKeyToAndroid, mapSystemKeyWithMetaToAndroid, mapW3cKeyToAndroid } from "../src/keys.ts";
import { ANDROID_USB_TOOLKIT } from "../src/tools.ts";

test("normalized key aliases map navigation and editing keys to Android keycodes", () => {
  const cases: Array<[string, number]> = [
    ["ArrowUp", AndroidKeyCode.ArrowUp],
    ["up", AndroidKeyCode.ArrowUp],
    ["arrow_up", AndroidKeyCode.ArrowUp],
    ["ArrowDown", AndroidKeyCode.ArrowDown],
    ["down", AndroidKeyCode.ArrowDown],
    ["arrow_down", AndroidKeyCode.ArrowDown],
    ["ArrowLeft", AndroidKeyCode.ArrowLeft],
    ["left", AndroidKeyCode.ArrowLeft],
    ["arrow_left", AndroidKeyCode.ArrowLeft],
    ["ArrowRight", AndroidKeyCode.ArrowRight],
    ["right", AndroidKeyCode.ArrowRight],
    ["arrow_right", AndroidKeyCode.ArrowRight],
    ["Tab", AndroidKeyCode.Tab],
    ["tab", AndroidKeyCode.Tab],
    ["Enter", AndroidKeyCode.Enter],
    ["return", AndroidKeyCode.Enter],
    ["Backspace", AndroidKeyCode.Backspace],
    ["del", AndroidKeyCode.Delete],
    ["Delete", AndroidKeyCode.Delete],
    ["ForwardDelete", AndroidKeyCode.Delete],
    ["forward_del", AndroidKeyCode.Delete],
    ["Escape", AndroidKeyCode.Escape],
    ["esc", AndroidKeyCode.Escape],
    ["Home", AndroidKeyCode.Home],
    ["MoveHome", AndroidKeyCode.Home],
    ["move_home", AndroidKeyCode.Home],
    ["End", AndroidKeyCode.End],
    ["MoveEnd", AndroidKeyCode.End],
    ["move_end", AndroidKeyCode.End],
    ["PageUp", AndroidKeyCode.PageUp],
    ["page_up", AndroidKeyCode.PageUp],
    ["PageDown", AndroidKeyCode.PageDown],
    ["page_down", AndroidKeyCode.PageDown],
    ["KEYCODE_MOVE_END", AndroidKeyCode.End],
    ["KEYCODE_FORWARD_DEL", AndroidKeyCode.Delete],
  ];
  for (const [key, expected] of cases) {
    const mapped = mapW3cKeyToAndroid(key);
    assert.ok(mapped, `expected ${key} to map`);
    assert.equal(mapped.keyCode, expected, `${key} keyCode`);
    assert.equal(mapped.metaState, 0, `${key} metaState`);
  }
});

test("editing aliases and ctrl chords emit ctrl metastate or Android edit keycodes", () => {
  const selectAll = mapW3cKeyToAndroid("select_all");
  assert.ok(selectAll);
  assert.equal(selectAll.keyCode, AndroidKeyCode.KeyA);
  assert.ok((selectAll.metaState & AndroidKeyEventMeta.Ctrl) !== 0);
  assert.ok((selectAll.metaState & AndroidKeyEventMeta.CtrlLeft) !== 0);

  for (const [key, keyCode] of [
    ["copy", AndroidKeyCode.AndroidCopy],
    ["paste", AndroidKeyCode.AndroidPaste],
    ["cut", AndroidKeyCode.AndroidCut],
  ] as const) {
    assert.deepEqual(mapW3cKeyToAndroid(key), { keyCode, metaState: 0 });
  }

  for (const [key, keyCode] of [
    ["a", AndroidKeyCode.KeyA],
    ["c", AndroidKeyCode.KeyC],
    ["v", AndroidKeyCode.KeyV],
    ["x", AndroidKeyCode.KeyX],
  ] as const) {
    const mapped = mapW3cKeyToAndroid(key, ["ctrl"]);
    assert.ok(mapped);
    assert.equal(mapped.keyCode, keyCode);
    assert.ok((mapped.metaState & AndroidKeyEventMeta.Ctrl) !== 0);
  }

  const chord = mapW3cKeyToAndroid("ctrl+shift+v");
  assert.ok(chord);
  assert.equal(chord.keyCode, AndroidKeyCode.KeyV);
  assert.ok((chord.metaState & AndroidKeyEventMeta.Ctrl) !== 0);
  assert.ok((chord.metaState & AndroidKeyEventMeta.Shift) !== 0);

  assert.equal(mapW3cKeyToAndroid("definitely_not_a_key"), null);
  assert.equal(mapSystemKeyToAndroid("home"), AndroidKeyCode.AndroidHome);
  assert.equal(mapSystemKeyToAndroid("del"), AndroidKeyCode.Delete);
  assert.equal(mapSystemKeyToAndroid("backspace"), AndroidKeyCode.Backspace);
  assert.equal(mapSystemKeyToAndroid("app_switch"), 187);
  assert.equal(mapSystemKeyToAndroid("paste"), AndroidKeyCode.AndroidPaste);
  assert.equal(mapSystemKeyToAndroid("select_all"), null);
  assert.equal(mapSystemKeyToAndroid("unknown_system_key"), null);

  const sysSelectAll = mapSystemKeyWithMetaToAndroid("select_all");
  assert.ok(sysSelectAll);
  assert.equal(sysSelectAll.keyCode, AndroidKeyCode.KeyA);
  assert.ok((sysSelectAll.metaState & AndroidKeyEventMeta.Ctrl) !== 0);
  assert.deepEqual(mapSystemKeyWithMetaToAndroid("del"), { keyCode: AndroidKeyCode.Delete, metaState: 0 });
  assert.deepEqual(mapSystemKeyWithMetaToAndroid("backspace"), { keyCode: AndroidKeyCode.Backspace, metaState: 0 });
});

test("input errors expose structured errorCode and concrete messages", () => {
  const unsupported = unsupportedKeyError("dev-1", "mystery_key", ["ctrl"]);
  assert.ok(unsupported instanceof OspPluginError);
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.errorCode, ANDROID_INPUT_ERROR_CODES.UNSUPPORTED_KEY);
  assert.ok(unsupported.message.includes("mystery_key"));
  assert.ok(unsupported.message.includes("ctrl"));

  const wrapped = inputDispatchError("dev-1", "text", new Error(""));
  assert.equal(wrapped.errorCode, ANDROID_INPUT_ERROR_CODES.INPUT_FAILED);
  assert.ok(wrapped.message.includes("text"));
  assert.ok(wrapped.message.length > 30);

  const existing = new OspPluginError({ status: 400, errorCode: "UNSUPPORTED_KEY", message: "keep me" });
  assert.equal(inputDispatchError("dev-1", "key", existing), existing);

  const serializer = new ScrcpyControlMessageSerializer(createScrcpyOptions("12ab34cd", "sharp"));
  const packet = serializeClipboardPacket(
    "dev-1",
    serializer,
    { sequence: 42n, paste: true, content: "中文" },
    "text",
  );
  assert.equal(packet[0], 9);
  assert.equal(new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getBigUint64(1, false), 42n);
});

test("classifyScreencapOutput distinguishes empty FLAG_SECURE, invalid PNG, and non-zero exit failures", () => {
  const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  assert.equal(classifyScreencapOutput("dev-1", { exitCode: 0, stdout: validPng, stderr: "" }), null);

  const emptyErr = classifyScreencapOutput("dev-1", { exitCode: 0, stdout: new Uint8Array(0), stderr: "" });
  assert.ok(emptyErr instanceof OspPluginError);
  assert.equal(emptyErr.status, 422);
  assert.equal(emptyErr.errorCode, ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_EMPTY);
  assert.match(emptyErr.message, /empty|FLAG_SECURE/i);

  const invalidErr = classifyScreencapOutput("dev-1", {
    exitCode: 0,
    stdout: new TextEncoder().encode("not a png"),
    stderr: "",
  });
  assert.ok(invalidErr instanceof OspPluginError);
  assert.equal(invalidErr.errorCode, ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_INVALID_IMAGE);
  assert.match(invalidErr.message, /not a png/);

  const failedErr = classifyScreencapOutput("dev-1", {
    exitCode: 1,
    stdout: new Uint8Array(0),
    stderr: "device offline\n",
  });
  assert.ok(failedErr instanceof OspPluginError);
  assert.equal(failedErr.errorCode, ANDROID_SCREENSHOT_ERROR_CODES.SCREEN_CAPTURE_FAILED);
  assert.match(failedErr.message, /device offline/);
});

test("usb-android toolkit separates writeAction metadata from readOnly and setup flags", () => {
  const parsed = ToolkitSpecSchema.parse(ANDROID_USB_TOOLKIT);
  const byName = new Map(parsed.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(
    {
      install: [byName.get("install_app")?.readOnly, byName.get("install_app")?.writeAction],
      openApp: [byName.get("open_app")?.readOnly, byName.get("open_app")?.writeAction],
      openUrl: [byName.get("open_url")?.readOnly, byName.get("open_url")?.writeAction],
      listApps: [
        byName.get("list_installed_apps")?.readOnly,
        byName.get("list_installed_apps")?.idempotent,
        byName.get("list_installed_apps")?.writeAction,
        byName.get("list_installed_apps")?.timeoutMs,
      ],
      foreground: [
        byName.get("get_foreground_app")?.readOnly,
        byName.get("get_foreground_app")?.idempotent,
        byName.get("get_foreground_app")?.writeAction,
        byName.get("get_foreground_app")?.timeoutMs,
      ],
      clipboard: [
        byName.get("get_clipboard")?.readOnly,
        byName.get("get_clipboard")?.idempotent,
        byName.get("get_clipboard")?.writeAction,
        byName.get("get_clipboard")?.timeoutMs,
      ],
      info: [byName.get("adb_shell_info")?.readOnly, byName.get("adb_shell_info")?.writeAction],
    },
    {
      install: [false, true],
      openApp: [false, false],
      openUrl: [false, false],
      listApps: [true, true, false, 10_000],
      foreground: [true, true, false, 5_000],
      clipboard: [true, true, false, 5_000],
      info: [true, false],
    },
  );
  assert.equal(byName.get("get_foreground_app")?.diagnosticRole, "foreground_app");
  assert.equal(byName.get("adb_shell_info")?.diagnosticRole, "device_info");
});
