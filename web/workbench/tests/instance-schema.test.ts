import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createInitialDraft,
  parseInstanceSchema,
  parseInstanceSchemaFields,
  validateAndBuildInstancePayload,
} from "../src/lib/instance-schema.ts";
import {
  buildDeviceApiPath,
  buildDeviceToolPath,
  buildStreamWsUrl,
  formatHashRoute,
  parseHashRoute,
} from "../src/lib/routes.ts";

describe("instanceConfigSchema form helpers", () => {
  const rawSchema = {
    type: "object",
    required: ["name", "host", "port"],
    properties: {
      name: { type: "string", title: "Display Name" },
      host: { type: "string", format: "hostname", title: "VNC Host" },
      port: { type: "number", default: 5900, minimum: 1, maximum: 65535 },
      mode: { type: "string", enum: ["interactive", "view-only"], default: "interactive" },
      viewOnly: { type: "boolean", default: false },
      password: {
        type: "string",
        format: "secret",
        title: "Password",
        "x-envAlternative": "passwordEnv",
      },
      endpoint: { type: "string", format: "uri" },
    },
  };

  it("parses schema defaults and validates required, hostname, number, enum, uri, and secret envAlternative", () => {
    const schema = parseInstanceSchema(rawSchema);
    assert.ok(schema);
    const fields = parseInstanceSchemaFields(schema);
    const draft = createInitialDraft(fields);
    assert.equal(draft.port, "5900");
    assert.equal(draft.mode, "interactive");
    assert.equal(draft.viewOnly, false);

    const invalid = validateAndBuildInstancePayload(schema, fields, {
      ...draft,
      name: "",
      host: "not valid host!",
      port: "abc",
      endpoint: "notaurl",
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.fieldErrors.name);
    assert.ok(invalid.fieldErrors.host);
    assert.ok(invalid.fieldErrors.port);
    assert.ok(invalid.fieldErrors.endpoint);

    const rejectedEnv = validateAndBuildInstancePayload(
      schema,
      fields,
      {
        ...draft,
        name: "Ubuntu Desktop",
        host: "127.0.0.1",
        port: "5901",
        endpoint: "https://example.org/vnc",
        passwordEnv: "AWS_SECRET_ACCESS_KEY",
      },
      { password: true },
    );
    assert.equal(rejectedEnv.ok, false);
    assert.ok(rejectedEnv.fieldErrors.password);

    const valid = validateAndBuildInstancePayload(
      schema,
      fields,
      {
        ...draft,
        name: "Ubuntu Desktop",
        host: "127.0.0.1",
        port: "5901",
        endpoint: "https://example.org/vnc",
        passwordEnv: "VNC_PASSWORD",
      },
      { password: true },
    );
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.payload, {
      name: "Ubuntu Desktop",
      host: "127.0.0.1",
      port: 5901,
      mode: "interactive",
      viewOnly: false,
      endpoint: "https://example.org/vnc",
      passwordEnv: "VNC_PASSWORD",
    });
  });

  it("rejects empty property objects or nested object properties", () => {
    assert.equal(parseInstanceSchema({ type: "object", properties: {} }), null);
    assert.equal(
      parseInstanceSchema({
        type: "object",
        properties: { nested: { type: "object", properties: {} } },
      }),
      null,
    );
  });
});

describe("2-segment device route encoding", () => {
  it("encodes colons in wireless ADB device IDs safely across HTTP, tools, WS, and hash routes", () => {
    assert.equal(
      buildDeviceApiPath("usb-android", "127.0.0.1:5555", "/input"),
      "/api/v1/devices/usb-android/127.0.0.1%3A5555/input",
    );
    assert.equal(
      buildDeviceToolPath("chrome-cdp", "tab:1", "chrome-cdp", "navigate"),
      "/api/v1/devices/chrome-cdp/tab%3A1/tools/chrome-cdp/navigate",
    );
    assert.equal(
      buildStreamWsUrl("usb-android", "127.0.0.1:5555", { protocol: "https:", host: "127.0.0.1:19627" }),
      "wss://127.0.0.1:19627/ws/stream/usb-android/127.0.0.1%3A5555",
    );

    const hash = formatHashRoute({ page: "device", pluginId: "usb-android", deviceId: "127.0.0.1:5555" });
    assert.equal(hash, "#/devices/usb-android/127.0.0.1%3A5555");
    assert.deepEqual(parseHashRoute(hash), {
      page: "device",
      pluginId: "usb-android",
      deviceId: "127.0.0.1:5555",
    });
  });
});
