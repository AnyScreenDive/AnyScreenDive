import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeVncTool } from "../src/tools.ts";

describe("executeVncTool transport error boundary", () => {
  it("catches RFB transport errors and returns structured { ok: false, fatal: false }", async () => {
    const res = await executeVncTool(
      "clipboard_paste",
      { text: "hello", paste: true },
      {
        ensureClient: async () => {
          throw new Error("RFB socket closed");
        },
        reconnect: async () => {
          throw new Error("RFB reconnect failed");
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.fatal, false);
    assert.match(res.error ?? "", /RFB socket closed/);
  });
});
