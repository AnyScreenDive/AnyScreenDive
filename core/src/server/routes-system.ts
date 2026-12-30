import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import {
  CORE_ERROR_CODES,
  LlmEndpointConfigSchema,
  PiModelConfigSchema,
  SkydiveModelConfigSchema,
  StorageQuotaConfigSchema,
  type CapabilitiesSnapshot,
  type CoreSettings,
} from "@anyscreendive/protocol";
import type { CorePaths } from "../config/paths.ts";
import type { SettingsStore } from "../config/settings.ts";
import type { PluginRegistry } from "../plugins/registry.ts";
import { listRunHistory } from "../skydive/report-history.ts";
import { HttpRouteError, installRouteErrorHandler, jsonValidator, parseDecodedParam } from "./route-helpers.ts";

export interface SystemRoutesDeps {
  readonly paths: CorePaths;
  readonly settingsStore: SettingsStore;
  readonly pluginRegistry: PluginRegistry;
  readonly getCapabilities: () => Promise<CapabilitiesSnapshot>;
  readonly onSettingsChanged?: (settings: CoreSettings) => void;
}

const SettingsPatchSchema = z.object({
  llm: z
    .object({
      default: LlmEndpointConfigSchema.partial().optional(),
      pi: PiModelConfigSchema.optional(),
      skydive: SkydiveModelConfigSchema.optional(),
    })
    .optional(),
  usePiHarness: z.boolean().optional(),
  allowedRemotePluginHosts: z.array(z.string().min(1)).optional(),
  storage: StorageQuotaConfigSchema.partial().optional(),
});

function resolveRunDir(runsDir: string, runId: string): string {
  if (!runId || runId.includes("/") || runId.includes("\\") || runId.includes("..") || runId.includes("\0")) {
    throw new HttpRouteError(400, CORE_ERROR_CODES.BAD_REQUEST, `Invalid runId '${runId}'`);
  }
  const root = path.resolve(runsDir);
  const target = path.resolve(root, runId);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new HttpRouteError(403, CORE_ERROR_CODES.BAD_REQUEST, "Run directory escape rejected");
  }
  return target;
}

export function registerSystemRoutes(app: Hono, deps: SystemRoutesDeps): void {
  installRouteErrorHandler(app);

  app.get("/api/v1/capabilities", async (c) => {
    return c.json(await deps.getCapabilities());
  });

  app.get("/api/v1/settings", async (c) => {
    return c.json({ ok: true, settings: await deps.settingsStore.load() });
  });

  app.put("/api/v1/settings", jsonValidator(SettingsPatchSchema), async (c) => {
    const patch = c.req.valid("json");
    const current = await deps.settingsStore.load();
    const settings = await deps.settingsStore.patch({
      ...(patch.llm
        ? {
            llm: {
              default: { ...current.llm.default, ...patch.llm.default },
              pi: patch.llm.pi ?? current.llm.pi,
              skydive: patch.llm.skydive ?? current.llm.skydive,
            },
          }
        : {}),
      usePiHarness: patch.usePiHarness,
      allowedRemotePluginHosts: patch.allowedRemotePluginHosts,
      ...(patch.storage
        ? { storage: { ...current.storage, ...patch.storage } }
        : {}),
    });
    deps.onSettingsChanged?.(settings);
    return c.json({ ok: true, settings });
  });

  app.get("/api/v1/reports", async (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 200;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(500, parsedLimit) : 200;
    const reports = await listRunHistory(deps.paths.runsDir, limit);
    return c.json({ ok: true, reports });
  });

  app.get("/api/v1/reports/:runId", async (c) => {
    const runId = parseDecodedParam(c, "runId");
    const runDir = resolveRunDir(deps.paths.runsDir, runId);
    const summaryRaw = await readFile(path.join(runDir, "summary.json"), "utf8").catch(() => null);
    const digest = await readFile(path.join(runDir, "digest.txt"), "utf8").catch(() => null);
    if (summaryRaw === null && digest === null) {
      throw new HttpRouteError(404, CORE_ERROR_CODES.NOT_FOUND, `Report '${runId}' not found`);
    }
    let summary: unknown = null;
    if (summaryRaw) {
      try {
        summary = JSON.parse(summaryRaw);
      } catch {
        summary = null;
      }
    }
    return c.json({ ok: true, runId, summary, digest });
  });

  app.delete("/api/v1/reports/:runId", async (c) => {
    const runId = parseDecodedParam(c, "runId");
    const runDir = resolveRunDir(deps.paths.runsDir, runId);
    await rm(runDir, { recursive: true, force: true });
    return c.json({ ok: true, runId });
  });

  app.get("/api/v1/skills", async (c) => {
    const pluginFilter = c.req.query("pluginId")?.trim();
    if (pluginFilter) {
      const skills = await deps.pluginRegistry.getPluginSkills(pluginFilter);
      return c.json({
        ok: true,
        pluginId: pluginFilter,
        skills: skills.map((s) => ({ name: s.name, sourcePath: s.sourcePath ?? null, bytes: Buffer.byteLength(s.markdown, "utf8") })),
      });
    }
    const summaries = deps.pluginRegistry.listPluginSummaries();
    const byPlugin: Record<string, Array<{ name: string; sourcePath: string | null; bytes: number }>> = {};
    for (const p of summaries) {
      const docs = await deps.pluginRegistry.getPluginSkills(p.pluginId);
      byPlugin[p.pluginId] = docs.map((s) => ({
        name: s.name,
        sourcePath: s.sourcePath ?? null,
        bytes: Buffer.byteLength(s.markdown, "utf8"),
      }));
    }
    return c.json({ ok: true, byPlugin });
  });
}
