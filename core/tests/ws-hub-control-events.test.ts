import assert from "node:assert/strict";
import test from "node:test";
import { CoreWsHub } from "../src/extension.ts";

test("CoreWsHub.onControlEvent delivers events, unsubscribes, and isolates listener failures", async () => {
  const hub = new CoreWsHub({ authManager: {} as never });
  const seen: string[] = [];
  const off = hub.onControlEvent((event) => seen.push(event.type));
  hub.onControlEvent(() => {
    throw new Error("listener failure");
  });
  const afterFailure: string[] = [];
  hub.onControlEvent((event) => afterFailure.push(event.type));
  try {
    hub.broadcastControl({ type: "capabilities_changed" });
    off();
    hub.broadcastControl({ type: "capabilities_changed" });
    assert.deepEqual(seen, ["capabilities_changed"]);
    assert.deepEqual(afterFailure, ["capabilities_changed", "capabilities_changed"]);
  } finally {
    await hub[Symbol.asyncDispose]();
  }
});
