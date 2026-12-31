import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseDeviceId, parsePluginId, type OspDevicePlugin } from "@anyscreendive/protocol";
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

test("active Pi turn receives steering and a host tool can transfer its device lease", { timeout: 20_000 }, async () => {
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
        } : { role: "assistant", content: "Done" };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const [data, reason] of [[delta, null], [{}, first ? "tool_calls" : "stop"]]) {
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
  const sessionId = "sess-steer-and-rebind";
  const steer = () => fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}/steer`, {
    headers, method: "POST", body: JSON.stringify({ text: "Continue with the other device" }),
  });
  assert.equal((await steer()).status, 409);
  const received = requested.signal.aborted ? Promise.resolve() : once(requested.signal, "abort", { signal: AbortSignal.timeout(8_000) });
  const start = await fetch(`${handle.baseUrl}/api/v1/tasks`, {
    headers, method: "POST", body: JSON.stringify({ sessionId, pluginId: "fixture-source", deviceId: "source", prompt: "Start" }),
  });
  assert.equal(start.status, 202);
  const { taskId } = await start.json();
  await received;
  try {
    const reply = await steer();
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { ok: true, steered: true });
  } finally {
    sendFirstResponse();
  }
  const deadline = AbortSignal.timeout(7_000);
  for (;;) {
    const response = await fetch(`${handle.baseUrl}/api/v1/tasks/${taskId}`, { headers, signal: deadline });
    const { task } = await response.json();
    if (task.isTerminal) {
      assert.equal(task.status, "completed", task.error);
      assert.equal(task.deviceId, "target");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(receivedSteering, true);
  assert.deepEqual(operations, [
    "lease:source", "incompatible", "lease:target", "release:source",
    "bound:fixture-target:target", "screenshot:target", "release:target",
  ]);
  const detail = await fetch(`${handle.baseUrl}/api/v1/sessions/${sessionId}`, { headers });
  assert.equal((await detail.json()).session.deviceId, "target");
  assert.equal((await steer()).status, 409);
});
