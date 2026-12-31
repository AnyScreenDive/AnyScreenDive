import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ControlEventSchema, parseDeviceId, parsePluginId, type OspDevicePlugin } from "@anyscreendive/protocol";
import WebSocket from "ws";
import { resolveCorePaths, startCoreServer } from "../src/extension.ts";
import { HttpRouteError } from "../src/server/route-helpers.ts";

function fixturePlugin(name: string, ids: string[], operations: string[], platform = "android"): OspDevicePlugin {
  const pluginId = parsePluginId(name);
  return {
    manifest: { ospVersion: "1", pluginId, name, version: "1.0.0", providerKind: "in-process", features: [] },
    listDevices: async () => ids.map((id) => ({
      pluginId, id: parseDeviceId(id), name: id, platform, state: "available",
      capabilities: { platform, codecs: ["jpeg"], inputs: ["touch"], nativeWidth: 64, nativeHeight: 64 },
    })),
    lease: async (id) => {
      operations.push(`lease:${id}`);
      return { ok: true, leaseId: id };
    },
    releaseLease: async (id) => { operations.push(`release:${id}`); },
    screenshot: async (id) => {
      operations.push(`screenshot:${id}`);
      return { ok: true, mimeType: "image/jpeg", width: 64, height: 64, timestampMs: Date.now(), dataBase64: "" };
    },
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };
}

test("interactive Pi steering, rebinding, and ask_user update busy devices over HTTP and WebSocket", { timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "asd-steer-rebind-"));
  await using resources = new AsyncDisposableStack();
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const operations: string[] = [];
  const requested = new AbortController();
  let sendFirstResponse!: () => void;
  let receivedSteering = false;
  let requests = 0;
  const model = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const first = ++requests === 1;
      const asking = requests === 2;
      const send = () => {
        const delta = first ? {
          role: "assistant",
          tool_calls: [{
            index: 0, id: "switch-device", type: "function",
            function: { name: "fixture_switch_device", arguments: "{}" },
          }, {
            index: 1, id: "capture-device", type: "function",
            function: { name: "device_control", arguments: '{"action":"screenshot"}' },
          }],
        } : asking ? {
          role: "assistant",
          tool_calls: [{
            index: 0, id: "ask-fixture", type: "function",
            function: { name: "ask_user", arguments: '{"title":"Continue","prompt":"Confirm target","kind":"text"}' },
          }],
        } : { role: "assistant", content: "Done" };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const [data, reason] of [[delta, null], [{}, first || asking ? "tool_calls" : "stop"]]) {
          const chunk = { id: `reply-${requests}`, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: data, finish_reason: reason }] };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.end("data: [DONE]\n\n");
      };
      if (first) {
        sendFirstResponse = send;
        requested.abort();
      } else {
        receivedSteering ||= raw.includes("Continue with the other device");
        send();
      }
    } catch {
      res.destroy();
    }
  }).listen(0, "127.0.0.1");
  resources.defer(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  await once(model, "listening");
  const baseUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  const paths = resolveCorePaths({ baseDirs: { data: path.join(root, "data"), config: path.join(root, "config"), cache: path.join(root, "cache") } });
  const handle = await startCoreServer({
    paths, port: 0, loadPlugins: false, writeAppControl: false,
    extHooks: {
      async registerPlugins(ctx) {
        await ctx.pluginRegistry.mountInProcessPlugin(fixturePlugin("fixture-source", ["source"], operations));
        await ctx.pluginRegistry.mountInProcessPlugin(fixturePlugin("fixture-target", ["target"], operations));
        await ctx.pluginRegistry.mountInProcessPlugin(fixturePlugin("fixture-desktop", ["desktop"], operations, "desktop"));
        await ctx.settingsStore.update((settings) => ({
          ...settings, llm: { default: { provider: "openai-compatible", baseUrl, model: "fixture", apiKey: "fixture-token", statefulKvCache: false } },
        }));
      },
      piExtension: {
        registerHostTools(ctx) {
          return [{
            name: "fixture_switch_device", label: "Switch device", description: "Change the active device",
            parameters: { type: "object", properties: {} },
            async execute() {
              const rebind = ctx.rebindDevice;
              if (!rebind) throw new Error("Missing rebindDevice");
              try {
                await rebind({ pluginId: parsePluginId("fixture-desktop"), deviceId: parseDeviceId("desktop") });
              } catch (err) {
                if (err instanceof HttpRouteError && err.errorCode === "INCOMPATIBLE_DEVICE_KIND") operations.push("incompatible");
                else throw err;
              }
              await rebind({ pluginId: parsePluginId("fixture-target"), deviceId: parseDeviceId("target") });
              operations.push(`bound:${ctx.pluginId}:${ctx.deviceId}`);
              return { content: [{ type: "text", text: "Device changed" }], details: {} };
            },
          }];
        },
      },
    },
  });
  resources.defer(() => handle.stop());
  const headers = { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" };
  const controlUrl = `ws://127.0.0.1:${handle.port}/ws/control`;
  const ws = new WebSocket(controlUrl, { headers });
  resources.defer(() => ws.terminate());
  const events = on(ws, "message", { signal: AbortSignal.timeout(15_000) });
  const nextEvent = async () => {
    for (;;) {
      const { value, done } = await events.next();
      assert.ok(!done && value);
      const event = ControlEventSchema.parse(JSON.parse(value[0].toString()));
      if (event.type === "control_snapshot" || event.type === "task_updated") return event;
    }
  };
  assert.deepEqual(await nextEvent(), { type: "control_snapshot", busyDeviceKeys: [] });
  const sessionId = "sess-steer-and-rebind";
  const steer = () => fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
    headers, method: "POST", body: JSON.stringify({ text: "Continue with the other device" }),
  });
  assert.equal((await steer()).status, 409);
  const received = requested.signal.aborted ? Promise.resolve() : once(requested.signal, "abort", { signal: AbortSignal.timeout(8_000) });
  const start = await fetch(`${handle.baseUrl}/api/v1/sessions/send`, {
    headers, method: "POST", body: JSON.stringify({ sessionId, pluginId: "fixture-source", deviceId: "source", prompt: "Start" }),
  });
  assert.equal(start.status, 202);
  await received;
  const running = await nextEvent();
  assert.equal(running.type, "task_updated");
  assert.equal(running.status, "running");
  assert.equal(running.isDeviceUIAutomationRunning, true);
  assert.deepEqual(running.busyDeviceKeys, ["fixture-source:source"]);
  const listBusy = async () => {
    const response = await fetch(`${handle.baseUrl}/api/v1/tasks`, { headers });
    assert.equal(response.status, 200);
    return (await response.json()).busyDeviceKeys;
  };
  assert.deepEqual(await listBusy(), ["fixture-source:source"]);
  try {
    const reply = await steer();
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { ok: true, steered: true });
  } finally {
    sendFirstResponse();
  }
  const moved = await nextEvent();
  assert.equal(moved.type, "task_updated");
  assert.equal(moved.taskId, null);
  assert.equal(moved.deviceId, "target");
  assert.deepEqual(moved.busyDeviceKeys, ["fixture-target:target"]);
  const waiting = await nextEvent();
  assert.equal(waiting.type, "task_updated");
  assert.equal(waiting.status, "needs_input");
  assert.equal(waiting.isTerminal, false);
  assert.equal(waiting.isDeviceUIAutomationRunning, false);
  assert.deepEqual(waiting.busyDeviceKeys, ["fixture-target:target"]);
  assert.deepEqual(await listBusy(), ["fixture-target:target"]);
  const newcomer = new WebSocket(controlUrl, { headers });
  resources.defer(() => newcomer.terminate());
  const [initial] = await once(newcomer, "message", { signal: AbortSignal.timeout(3_000) });
  assert.deepEqual(JSON.parse(initial.toString()), { type: "control_snapshot", busyDeviceKeys: ["fixture-target:target"] });
  const detailUrl = `${handle.baseUrl}/api/v1/sessions/${sessionId}`;
  let requestId: string | undefined;
  const pendingDeadline = AbortSignal.timeout(3_000);
  while (!requestId) {
    const detail = await fetch(detailUrl, { headers, signal: pendingDeadline });
    requestId = (await detail.json()).session?.pendingQuestion?.requestId;
    if (!requestId) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(requestId);
  const answer = await fetch(`${detailUrl}/ask-user`, {
    headers, method: "POST", body: JSON.stringify({ requestId, answer: "confirmed" }),
  });
  assert.equal(answer.status, 200);
  const resumed = await nextEvent();
  assert.equal(resumed.type, "task_updated");
  assert.equal(resumed.status, "running");
  assert.deepEqual(resumed.busyDeviceKeys, ["fixture-target:target"]);
  const complete = await nextEvent();
  assert.equal(complete.type, "task_updated");
  assert.equal(complete.status, "completed");
  assert.equal(complete.isTerminal, true);
  assert.deepEqual(complete.busyDeviceKeys, []);
  assert.deepEqual(await listBusy(), []);
  assert.equal(receivedSteering, true);
  assert.deepEqual(operations, [
    "lease:source", "incompatible", "lease:target", "release:source",
    "bound:fixture-target:target", "screenshot:target", "release:target",
  ]);
  const detail = await fetch(detailUrl, { headers });
  assert.equal((await detail.json()).session.deviceId, "target");
  assert.equal((await steer()).status, 409);
});
