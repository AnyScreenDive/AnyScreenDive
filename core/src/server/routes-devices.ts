import type { Hono } from "hono";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  DeviceInputRequestSchema,
  DeviceLeaseRequestSchema,
  OSP_FEATURES,
  ToolCallRequestSchema,
  normalizeScreenshotOptions,
  toIsoTimestampUtc,
  type DeviceInputEvent,
  type GenerationId,
} from "@anyscreendive/protocol";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import type { ResilientDeviceDriverPort } from "../plugins/resilience.ts";
import {
  HttpRouteError,
  installRouteErrorHandler,
  jsonValidator,
  parseDecodedParam,
  parseDeviceParam,
  parsePluginParam,
  pluginErrorJson,
  toStructuredPluginError,
} from "./route-helpers.ts";

export interface DeviceRoutesDeps {
  readonly pluginRegistry: PluginRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly onDeviceRemoved?: (pluginId: string, deviceId: string) => Promise<void> | void;
  readonly onDevicesChanged?: (pluginId: string) => void;
  readonly onPluginsChanged?: (pluginId?: string) => void;
  readonly onActivity?: () => void;
}

const InstanceConfigBodySchema = z.record(z.unknown());

function requirePlugin(registry: PluginRegistry, pluginId: string): ResilientDeviceDriverPort {
  const plugin = registry.getPlugin(pluginId);
  if (!plugin) {
    throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${pluginId}' not found`);
  }
  return plugin;
}

export function registerDeviceRoutes(app: Hono, deps: DeviceRoutesDeps): void {
  installRouteErrorHandler(app);

  app.get("/api/v1/plugins", (c) => {
    return c.json({ ok: true, plugins: deps.pluginRegistry.listPluginSummaries() });
  });

  app.post("/api/v1/plugins/register", async (c) => {
    deps.onActivity?.();
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, "Invalid JSON body");
    }
    const plugin = await deps.pluginRegistry.registerDynamicPlugin(body);
    deps.onPluginsChanged?.(plugin.pluginId);
    return c.json({ ok: true, plugin });
  });

  app.delete("/api/v1/plugins/:id", async (c) => {
    const id = parsePluginParam(c, "id");
    const removed = await deps.pluginRegistry.unregisterPlugin(id);
    if (!removed) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Plugin '${id}' not found`);
    }
    deps.onPluginsChanged?.(id);
    return c.json({ ok: true, pluginId: id });
  });

  app.get("/api/v1/plugins/:id/instance-schema", async (c) => {
    const id = parsePluginParam(c, "id");
    requirePlugin(deps.pluginRegistry, id);
    const schema = await deps.pluginRegistry.getInstanceSchema(id);
    return c.json({ ok: true, pluginId: id, instanceConfigSchema: schema ?? null });
  });

  app.post("/api/v1/plugins/:id/refresh", async (c) => {
    deps.onActivity?.();
    const id = parsePluginParam(c, "id");
    requirePlugin(deps.pluginRegistry, id);
    const devices = await deps.pluginRegistry.refreshDevices(id);
    deps.onDevicesChanged?.(id);
    return c.json({ ok: true, pluginId: id, devices });
  });

  app.get("/api/v1/devices", async (c) => {
    const pluginFilter = c.req.query("pluginId")?.trim();
    const all = await deps.pluginRegistry.listAllDevices();
    const devices = pluginFilter
      ? all.filter((d) => (d as { pluginId?: string }).pluginId === pluginFilter)
      : all;
    return c.json({ ok: true, devices });
  });

  app.post("/api/v1/devices/:pluginId", jsonValidator(InstanceConfigBodySchema), async (c) => {
    deps.onActivity?.();
    const pluginId = parsePluginParam(c);
    const plugin = requirePlugin(deps.pluginRegistry, pluginId);
    if (!deps.pluginRegistry.hasFeature(pluginId, OSP_FEATURES.INSTANCE_CRUD) || !plugin.createDevice) {
      throw new HttpRouteError(
        405,
        CORE_ERROR_CODES.BAD_REQUEST,
        `Plugin '${pluginId}' does not support instance creation`,
      );
    }
    const body = c.req.valid("json");
    const device = await plugin.createDevice(body, { signal: c.req.raw.signal });
    deps.onDevicesChanged?.(pluginId);
    return c.json({ ok: true, device }, device.state === "provisioning" ? 202 : 201);
  });

  app.delete("/api/v1/devices/:pluginId/:deviceId", async (c) => {
    deps.onActivity?.();
    const pluginId = parsePluginParam(c);
    const deviceId = parseDeviceParam(c);
    const plugin = requirePlugin(deps.pluginRegistry, pluginId);
    if (!deps.pluginRegistry.hasFeature(pluginId, OSP_FEATURES.INSTANCE_CRUD) || !plugin.deleteDevice) {
      throw new HttpRouteError(405, CORE_ERROR_CODES.NOT_DELETABLE, `Plugin '${pluginId}' does not support device deletion`);
    }
    // Fail closed on listDevices error so transient plugin hiccups never bypass deletable: false.
    const existing = (await plugin.listDevices({ signal: c.req.raw.signal })).find((d) => d.id === deviceId);
    if (existing && existing.deletable === false) {
      throw new HttpRouteError(405, CORE_ERROR_CODES.NOT_DELETABLE, `Device '${pluginId}/${deviceId}' is not deletable`);
    }
    // Delete on plugin BEFORE evicting streams/tasks/sessions so rejected deletes never cut live streams.
    await plugin.deleteDevice(deviceId, { signal: c.req.raw.signal });
    await deps.onDeviceRemoved?.(pluginId, deviceId);
    deps.onDevicesChanged?.(pluginId);
    return c.json({ ok: true, pluginId, deviceId });
  });

  app.post(
    "/api/v1/devices/:pluginId/:deviceId/lease",
    jsonValidator(DeviceLeaseRequestSchema),
    async (c) => {
      deps.onActivity?.();
      const pluginId = parsePluginParam(c);
      const deviceId = parseDeviceParam(c);
      const plugin = requirePlugin(deps.pluginRegistry, pluginId);
      const req = c.req.valid("json");
      await plugin.ensureLease(deviceId, req.meta);
      const ttlSeconds = req.ttlSeconds ?? 120;
      return c.json({
        ok: true,
        leaseId: `lease:${pluginId}:${deviceId}`,
        expiresAt: toIsoTimestampUtc(Date.now() + ttlSeconds * 1000),
      });
    },
  );

  app.delete("/api/v1/devices/:pluginId/:deviceId/lease", async (c) => {
    const pluginId = parsePluginParam(c);
    const deviceId = parseDeviceParam(c);
    const plugin = requirePlugin(deps.pluginRegistry, pluginId);
    await plugin.releaseActiveLease(deviceId);
    return c.json({ ok: true });
  });

  app.get("/api/v1/devices/:pluginId/:deviceId/screenshot", async (c) => {
    const pluginId = parsePluginParam(c);
    const deviceId = parseDeviceParam(c);
    const plugin = requirePlugin(deps.pluginRegistry, pluginId);
    const shotOpts = normalizeScreenshotOptions({
      maxEdge: c.req.query("maxEdge"),
      quality: c.req.query("quality"),
    });
    const shot = await plugin.screenshot(deviceId, { ...shotOpts, signal: c.req.raw.signal });
    return c.json(shot);
  });

  app.post(
    "/api/v1/devices/:pluginId/:deviceId/input",
    jsonValidator(DeviceInputRequestSchema),
    async (c) => {
      deps.onActivity?.();
      const pluginId = parsePluginParam(c);
      const deviceId = parseDeviceParam(c);
      const plugin = requirePlugin(deps.pluginRegistry, pluginId);
      const body = c.req.valid("json");
      const events: DeviceInputEvent[] = "events" in body ? body.events : [body];
      const hasResize = events.some((ev) => ev.type === "resize");
      if (hasResize) {
        const dev = plugin.getDiscoveryState().devices.find((d) => d.id === deviceId);
        if (dev && !dev.capabilities.inputs.includes("resize")) {
          throw new HttpRouteError(
            405,
            CORE_ERROR_CODES.BAD_REQUEST,
            `Device '${pluginId}/${deviceId}' does not support resize input`,
          );
        }
      }
      const expectedGeneration: GenerationId | undefined =
        "events" in body ? body.expectedGeneration : undefined;
      try {
        const result = await plugin.sendInput(deviceId, events, expectedGeneration, {
          signal: c.req.raw.signal,
        });
        if (hasResize && result.ok) {
          deps.onDevicesChanged?.(pluginId);
        }
        return c.json(result);
      } catch (err) {
        return pluginErrorJson(c, err, 502);
      }
    },
  );

  app.get("/api/v1/devices/:pluginId/:deviceId/tools", async (c) => {
    const pluginId = parsePluginParam(c);
    const deviceId = parseDeviceParam(c);
    const plugin = requirePlugin(deps.pluginRegistry, pluginId);
    const toolkits = await plugin.listTools(deviceId, { signal: c.req.raw.signal });
    return c.json({ ok: true, toolkits });
  });

  app.post(
    "/api/v1/devices/:pluginId/:deviceId/tools/:toolkitId/:toolName",
    jsonValidator(ToolCallRequestSchema),
    async (c) => {
      deps.onActivity?.();
      const pluginId = parsePluginParam(c);
      const deviceId = parseDeviceParam(c);
      const toolkitId = parseDecodedParam(c, "toolkitId");
      const toolName = parseDecodedParam(c, "toolName");
      const plugin = requirePlugin(deps.pluginRegistry, pluginId);
      const req = c.req.valid("json");
      const toolkits = await plugin.listTools(deviceId, { signal: c.req.raw.signal }).catch(() => []);
      const spec = toolkits
        .find((tk) => tk.toolkitId === toolkitId)
        ?.tools.find((t) => t.name === toolName);
      const wantsNdjson = (c.req.header("accept") ?? "").toLowerCase().includes("application/x-ndjson");
      if (wantsNdjson) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            const writeLine = (obj: Record<string, unknown>) => {
              try {
                controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
              } catch {
                // Client disconnected before stream finished.
              }
            };
            try {
              const result = await deps.toolDispatcher.dispatch({
                port: plugin,
                deviceId,
                toolkitId,
                toolName,
                req,
                spec,
                signal: c.req.raw.signal,
                onProgress: (ev) => writeLine({ type: "progress", ...ev }),
              });
              writeLine(result as unknown as Record<string, unknown>);
            } catch (err) {
              const info = toStructuredPluginError(err, 502);
              writeLine({
                ok: false,
                errorCode: info.errorCode,
                error: info.message,
                message: info.message,
                fatal: true,
                ...info.extra,
              });
            } finally {
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      try {
        const result = await deps.toolDispatcher.dispatch({
          port: plugin,
          deviceId,
          toolkitId,
          toolName,
          req,
          spec,
          signal: c.req.raw.signal,
        });
        return c.json(result);
      } catch (err) {
        return pluginErrorJson(c, err, 502);
      }
    },
  );
}
