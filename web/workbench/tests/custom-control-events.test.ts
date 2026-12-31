import assert from "node:assert/strict";
import test from "node:test";
import {
  setCustomControlEventHandler,
  useWorkbenchStore,
  type CustomControlEventPayload,
} from "../src/store/workbenchStore.ts";

test("workbenchStore forwards ControlEvent type=custom to registered handler and cleans up", () => {
  const received: CustomControlEventPayload[] = [];
  const unsubscribe = setCustomControlEventHandler((event) => {
    received.push(event);
  });

  try {
    useWorkbenchStore.getState().applyControlEventBatch([
      { type: "busy_devices_changed", busyDeviceKeys: ["chrome-cdp:dev-1"] },
      { type: "custom", event: "fixture.pool_changed", data: { count: 3 } },
    ]);
    assert.deepEqual(useWorkbenchStore.getState().busyDeviceKeys, ["chrome-cdp:dev-1"]);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      type: "custom",
      event: "fixture.pool_changed",
      data: { count: 3 },
    });
  } finally {
    unsubscribe();
    useWorkbenchStore.getState().applyControlEventBatch([
      { type: "busy_devices_changed", busyDeviceKeys: [] },
      { type: "custom", event: "fixture.after_unsub", data: { ignored: true } },
    ]);
  }
  assert.equal(received.length, 1);
});
