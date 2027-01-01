import http from "node:http";
import { parseDeviceId, parsePluginId, type DeviceDTO, type OspDevicePlugin } from "@anyscreendive/protocol";
import type { DeviceDriverPort } from "../src/plugins/types.ts";

export function makeDriver(pluginId: string, devices: DeviceDTO[], delayMs = 0): DeviceDriverPort {
  const pid = parsePluginId(pluginId);
  return {
    pluginId: pid,
    providerKind: "in-process",
    isLoopback: true,
    getManifest: async () => ({
      ospVersion: "1",
      pluginId: pid,
      name: pluginId,
      version: "1.0.0",
      providerKind: "in-process",
      features: [],
    }),
    listDevices: async ({ signal } = {}) => {
      if (delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          }, { once: true });
        });
      }
      return devices;
    },
    lease: async () => ({ ok: true, leaseId: "lease-1" }),
    releaseLease: async () => {},
    screenshot: async () => ({
      ok: true,
      mimeType: "image/jpeg",
      width: 100,
      height: 100,
      timestampMs: Date.now(),
      dataBase64: "",
    }),
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };
}

export function rawHttpGet(port: number, reqPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

export function makeFixturePlugin(
  name: string,
  ids: string[],
  options: { platform?: string; operations?: string[] } = {},
): OspDevicePlugin {
  const pluginId = parsePluginId(name);
  const platform = options.platform ?? "android";
  const operations = options.operations;
  return {
    manifest: { ospVersion: "1", pluginId, name, version: "1.0.0", providerKind: "in-process", features: [] },
    listDevices: async () =>
      ids.map((id) => ({
        pluginId,
        id: parseDeviceId(id),
        name: id,
        platform,
        state: "available",
        capabilities: { platform, codecs: ["jpeg"], inputs: ["touch"], nativeWidth: 64, nativeHeight: 64 },
      })),
    lease: async (id) => {
      operations?.push(`lease:${id}`);
      return { ok: true, leaseId: id };
    },
    releaseLease: async (id) => {
      operations?.push(`release:${id}`);
    },
    screenshot: async (id) => {
      operations?.push(`screenshot:${id}`);
      return { ok: true, mimeType: "image/jpeg", width: 64, height: 64, timestampMs: Date.now(), dataBase64: "" };
    },
    sendInput: async () => ({ ok: true }),
    listTools: async () => [],
    callTool: async () => ({ ok: true, summary: "ok", error: null, fatal: false }),
    openStream: async () => ({ close: async () => {} }),
    stop: async () => {},
  };
}
