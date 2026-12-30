import assert from "node:assert/strict";
import test from "node:test";
import { validateInstanceConfig } from "@anyscreendive/protocol";
import {
  WIRELESS_INSTANCE_CONFIG_SCHEMA,
  classifyAdbConnectOutput,
  classifyAdbSerial,
  formatWirelessSerial,
  isLoopbackHostname,
  parseAdbDevices,
  parseWirelessInstanceInput,
} from "../src/adb.ts";
import { DEFAULT_SCRCPY_SERVER_SHA256, isValidScrcpyJar } from "../src/scrcpy-stream.ts";
import { parseResolvedActivity } from "../src/tools.ts";

test("parseAdbDevices supports macOS, Linux, Windows WinUSB (no usb: token), wireless, and emulator", () => {
  const output = [
    "List of devices attached",
    "* daemon started successfully",
    "R5CT123456A            device usb:1-2 product:panther model:Pixel_7 device:panther transport_id:1",
    "WINUSB99887            device model:Galaxy_S24 transport_id:2",
    "LINDEV4455             unauthorized transport_id:3",
    "198.51.100.20:5555    device product:qcom model:Test_Phone transport_id:4",
    "emulator-5554          device model:sdk_gphone64 transport_id:5",
    "DUP_SERIAL             offline transport_id:6",
    "DUP_SERIAL             device transport_id:7",
  ].join("\n");

  const devices = parseAdbDevices(output);
  assert.equal(devices.length, 6);
  assert.deepEqual(devices[0], {
    serial: "R5CT123456A",
    kind: "usb",
    model: "Pixel 7",
    state: "device",
    isReady: true,
    transportId: "1",
  });
  assert.equal(devices[1]?.serial, "WINUSB99887");
  assert.equal(devices[1]?.kind, "usb");
  assert.equal(devices[2]?.state, "unauthorized");
  assert.equal(devices[2]?.isReady, false);
  assert.equal(devices[3]?.kind, "wireless");
  assert.equal(devices[4]?.kind, "emulator");
  assert.equal(devices[5]?.serial, "DUP_SERIAL");
  assert.equal(devices[5]?.state, "device");
  assert.equal(devices[5]?.transportId, "7");
});

test("wireless ADB config validation matches OSP instanceConfigSchema and rejects invalid hosts/ports", () => {
  const parsed = parseWirelessInstanceInput({ name: "Office Pixel", host: "pixel.local", port: "5555" });
  assert.deepEqual(parsed, { name: "Office Pixel", host: "pixel.local", port: 5555 });
  assert.equal(formatWirelessSerial(parsed.host, parsed.port), "pixel.local:5555");

  const defaultPort = parseWirelessInstanceInput({ name: "Lab Phone", host: "phone.test" });
  assert.equal(defaultPort.port, 5555);

  const ospValidated = validateInstanceConfig(WIRELESS_INSTANCE_CONFIG_SCHEMA, {
    name: "Lab Phone",
    host: "phone.test",
  });
  assert.equal(ospValidated.ok, true);

  assert.throws(
    () => parseWirelessInstanceInput({ name: "Bad", host: "[::1]", port: 5555 }),
    (err: unknown) => err instanceof Error && "errorCode" in err && err.errorCode === "INVALID_INSTANCE_CONFIG",
  );
  assert.throws(
    () => parseWirelessInstanceInput({ name: "", host: "bad host", port: 70000 }),
    (err: unknown) => err instanceof Error && "fieldErrors" in err && typeof err.fieldErrors === "object",
  );
});

test("classifyAdbSerial, isLoopbackHostname, and classifyAdbConnectOutput", () => {
  assert.equal(classifyAdbSerial("ZX1G2233"), "usb");
  assert.equal(classifyAdbSerial("phone.local:5555"), "wireless");
  assert.equal(classifyAdbSerial("adb-123._adb-tls-connect._tcp"), "wireless");
  assert.equal(classifyAdbSerial("emulator-5554"), "emulator");

  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("phone.local"), false);

  assert.deepEqual(classifyAdbConnectOutput(0, "connected to phone.local:5555"), { kind: "connected" });
  assert.deepEqual(classifyAdbConnectOutput(0, "already connected to phone.local:5555"), {
    kind: "already_connected",
  });
  assert.deepEqual(classifyAdbConnectOutput(0, "device offline"), { kind: "offline" });
  assert.equal(classifyAdbConnectOutput(1, "failed to connect").kind, "failed");
});

test("isValidScrcpyJar and parseResolvedActivity enforce integrity and avoid monkey fallback", () => {
  assert.equal(isValidScrcpyJar(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])), false);
  const fakeZip = new Uint8Array(12_000);
  fakeZip.set([0x50, 0x4b, 0x03, 0x04], 0);
  assert.equal(isValidScrcpyJar(fakeZip), true);
  assert.equal(isValidScrcpyJar(fakeZip, DEFAULT_SCRCPY_SERVER_SHA256), false);

  const nonZip = new Uint8Array(12_000);
  assert.equal(isValidScrcpyJar(nonZip), false);

  assert.equal(
    parseResolvedActivity("priority=0 preferredOrder=0 match=0x108000\ncom.android.settings/.Settings\n"),
    "com.android.settings/.Settings",
  );
  assert.equal(parseResolvedActivity("No activity found"), null);
});
