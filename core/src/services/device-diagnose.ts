import {
  CORE_ERROR_CODES,
  parseDeviceId,
  toIsoTimestampUtc,
  type PlatformKind,
  type ToolkitSpec,
} from "@anyscreendive/protocol";
import type { PluginRegistry } from "../plugins/registry.ts";
import type { ToolDispatcher } from "../plugins/tool-dispatcher.ts";
import { errorMessage } from "../shared/utils.ts";

export type DiagnoseScope = "summary" | "dom" | "full";

export interface DiagnoseDeviceOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly platform?: PlatformKind;
  readonly scope?: DiagnoseScope;
  readonly forceRefresh?: boolean;
  readonly signal?: AbortSignal;
  readonly isDeviceBusyInRun?: boolean;
}

export interface DiagnoseDeviceResult {
  readonly ok: boolean;
  readonly status: "ready" | "partial" | "timeout" | "busy_in_run" | "stopped" | "error";
  readonly pluginId: string;
  readonly deviceId: string;
  readonly platform: string;
  readonly sampledAt: string;
  readonly cached?: boolean;
  readonly found: boolean;
  readonly diagnostics?: Record<string, unknown> | null;
  readonly toolkitsCount?: number;
  readonly lastCachedRuntime?: Record<string, unknown> | null;
  readonly errorCode?: string;
  readonly error?: string;
}

export interface OpenDeviceUrlOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly url: string;
  readonly packageName?: string;
  readonly signal?: AbortSignal;
}

export interface OpenDeviceUrlResult {
  readonly ok: boolean;
  readonly opened: string;
  readonly route?: string;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface DismissSystemAlertOptions {
  readonly pluginId: string;
  readonly deviceId: string;
  readonly button?: string;
  readonly expectedAlertText?: string;
  readonly signal?: AbortSignal;
}

export interface DismissSystemAlertResult {
  readonly status: "no_alert" | "dismissed" | "changed" | "unknown";
  readonly alertText?: string;
  readonly clickedButton?: string;
  readonly buttons?: string[];
  readonly error?: string;
}

export interface DeviceOpsServiceDeps {
  readonly pluginRegistry: PluginRegistry;
  readonly toolDispatcher: ToolDispatcher;
  readonly cacheTtlMs?: number;
  readonly summaryTimeoutMs?: number;
  readonly fullTimeoutMs?: number;
}

interface CacheEntry {
  readonly expiresAt: number;
  readonly writeGen: number;
  readonly result: DiagnoseDeviceResult;
}

const PLACEHOLDER_RE = /\bURL\d+\b/;

function raceTimeout<T>(
  op: Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (signal?.aborted) return Promise.resolve({ timedOut: true });
  return new Promise((resolve, reject) => {
    let done = false;
    const end = (cb: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cb();
    };
    const onAbort = () => end(() => resolve({ timedOut: true }));
    const timer = setTimeout(onAbort, Math.max(50, ms));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    op.then(
      (value) => end(() => resolve({ timedOut: false, value })),
      (err) => end(() => reject(err)),
    );
  });
}

function findTool(
  toolkits: readonly ToolkitSpec[],
  candidates: readonly string[],
): { toolkitId: string; spec: ToolkitSpec["tools"][number] } | null {
  for (const name of candidates) {
    for (const tk of toolkits) {
      const spec = tk.tools.find((t) => t.name === name);
      if (spec) return { toolkitId: tk.toolkitId, spec };
    }
  }
  return null;
}

/**
 * OSP v1 device diagnostics, URL navigation, and system-alert orchestration.
 * Routes purely through `PluginRegistry` + `ToolDispatcher` with write-generation
 * cache invalidation and run-lock isolation.
 */
export class DeviceOpsService {
  private readonly deps: DeviceOpsServiceDeps;
  private readonly cacheTtlMs: number;
  private readonly writeGens = new Map<string, number>();
  private readonly runLocks = new Map<string, number>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastRuntime = new Map<string, Record<string, unknown>>();

  constructor(deps: DeviceOpsServiceDeps) {
    this.deps = deps;
    this.cacheTtlMs = deps.cacheTtlMs ?? 3_000;
  }

  private keyOf(pluginId: string, deviceId: string): string {
    return `${pluginId}:${deviceId}`;
  }

  getWriteGen(pluginId: string, deviceId: string): number {
    return this.writeGens.get(this.keyOf(pluginId, deviceId)) ?? 0;
  }

  isRunLocked(pluginId: string, deviceId: string): boolean {
    return (this.runLocks.get(this.keyOf(pluginId, deviceId)) ?? 0) > 0;
  }

  invalidateWriteGen(pluginId: string, deviceId: string): number {
    const k = this.keyOf(pluginId, deviceId);
    const next = (this.writeGens.get(k) ?? 0) + 1;
    this.writeGens.set(k, next);
    for (const ck of this.cache.keys()) {
      if (ck.startsWith(`${k}|`)) this.cache.delete(ck);
    }
    return next;
  }

  acquireRunLock(pluginId: string, deviceId: string): () => void {
    const k = this.keyOf(pluginId, deviceId);
    this.runLocks.set(k, (this.runLocks.get(k) ?? 0) + 1);
    this.invalidateWriteGen(pluginId, deviceId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.runLocks.get(k) ?? 1) - 1;
      if (left <= 0) this.runLocks.delete(k);
      else this.runLocks.set(k, left);
      this.invalidateWriteGen(pluginId, deviceId);
    };
  }

  async diagnoseDevice(opts: DiagnoseDeviceOptions): Promise<DiagnoseDeviceResult> {
    const scope: DiagnoseScope = opts.scope ?? "summary";
    const key = this.keyOf(opts.pluginId, opts.deviceId);
    const startGen = this.getWriteGen(opts.pluginId, opts.deviceId);
    const last = this.lastRuntime.get(key) ?? null;
    const sampledAt = toIsoTimestampUtc(Date.now());
    const base = { pluginId: opts.pluginId, deviceId: opts.deviceId, sampledAt };

    if (opts.isDeviceBusyInRun || this.isRunLocked(opts.pluginId, opts.deviceId)) {
      return {
        ok: true,
        status: "busy_in_run",
        ...base,
        platform: opts.platform ?? "unknown",
        found: Boolean(last),
        lastCachedRuntime: last,
      };
    }

    const cacheKey = `${key}|${scope}`;
    if (!opts.forceRefresh) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.writeGen === startGen && Date.now() < hit.expiresAt) {
        return { ...hit.result, cached: true };
      }
    }

    const timeoutMs =
      scope === "summary"
        ? (this.deps.summaryTimeoutMs ?? 4_000)
        : (this.deps.fullTimeoutMs ?? 12_000);

    let result: DiagnoseDeviceResult;
    try {
      const raced = await raceTimeout(this.runDiagnose(opts, sampledAt), timeoutMs, opts.signal);
      result = raced.timedOut
        ? {
            ok: false,
            status: "timeout",
            ...base,
            platform: opts.platform ?? "unknown",
            found: false,
            lastCachedRuntime: last,
            errorCode: "DIAGNOSE_TIMEOUT",
            error: `Device diagnosis timed out (${timeoutMs}ms)`,
          }
        : raced.value;
    } catch (err) {
      result = {
        ok: false,
        status: "error",
        ...base,
        platform: opts.platform ?? "unknown",
        found: false,
        lastCachedRuntime: last,
        errorCode: "DIAGNOSE_FAILED",
        error: errorMessage(err),
      };
    }

    if (this.getWriteGen(opts.pluginId, opts.deviceId) === startGen && result.status === "ready") {
      this.cache.set(cacheKey, { expiresAt: Date.now() + this.cacheTtlMs, writeGen: startGen, result });
      if (result.diagnostics) {
        this.lastRuntime.set(key, result.diagnostics);
      }
    }
    return result;
  }

  private async runDiagnose(opts: DiagnoseDeviceOptions, sampledAt: string): Promise<DiagnoseDeviceResult> {
    const port = this.deps.pluginRegistry.getPlugin(opts.pluginId);
    if (!port) {
      return {
        ok: false,
        status: "error",
        pluginId: opts.pluginId,
        deviceId: opts.deviceId,
        platform: opts.platform ?? "unknown",
        sampledAt,
        found: false,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        error: `Plugin '${opts.pluginId}' not found`,
      };
    }
    const deviceId = parseDeviceId(opts.deviceId);
    const devices = await port.listDevices({ signal: opts.signal });
    const device = devices.find((d) => d.id === deviceId);
    if (!device) {
      return {
        ok: false,
        status: "error",
        pluginId: opts.pluginId,
        deviceId: opts.deviceId,
        platform: opts.platform ?? "unknown",
        sampledAt,
        found: false,
        errorCode: CORE_ERROR_CODES.NOT_FOUND,
        error: `Device '${opts.pluginId}/${opts.deviceId}' not found`,
      };
    }

    const toolkits = await port.listTools(deviceId, { signal: opts.signal }).catch(() => [] as ToolkitSpec[]);
    const diagTool = findTool(toolkits, ["page_diagnostics", "adb_shell_info", "device_diagnostics"]);
    let diagnostics: Record<string, unknown> | null = device.meta ? { ...device.meta } : null;
    const tabsTool = findTool(toolkits, ["list_tabs"]);
    for (const tool of [diagTool, tabsTool]) {
      if (!tool) continue;
      const resp = await this.deps.toolDispatcher
        .dispatch({
          port,
          deviceId,
          toolkitId: tool.toolkitId,
          toolName: tool.spec.name,
          req: { args: {} },
          spec: tool.spec,
          signal: opts.signal,
        })
        .catch(() => null);
      if (resp?.ok && resp.data) {
        diagnostics = { ...(diagnostics ?? {}), ...resp.data };
      }
    }
    if (Array.isArray(diagnostics?.tabs)) {
      diagnostics.tabsCount = diagnostics.tabs.length;
      diagnostics.targetGeneration = diagnostics.generation ?? device.meta?.generation;
    }

    return {
      ok: true,
      status: device.state === "offline" ? "stopped" : "ready",
      pluginId: opts.pluginId,
      deviceId: opts.deviceId,
      platform: device.platform,
      sampledAt,
      found: true,
      diagnostics,
      toolkitsCount: toolkits.length,
    };
  }

  async openDeviceUrl(opts: OpenDeviceUrlOptions): Promise<OpenDeviceUrlResult> {
    const url = opts.url.trim();
    this.invalidateWriteGen(opts.pluginId, opts.deviceId);
    if (!url) return { ok: false, opened: "", errorCode: "EMPTY_URL", error: "URL cannot be empty" };
    if (PLACEHOLDER_RE.test(url)) {
      return { ok: false, opened: url, errorCode: "UNEXPANDED_URL_PLACEHOLDER", error: `Unexpanded URL placeholder: ${url}` };
    }
    const port = this.deps.pluginRegistry.getPlugin(opts.pluginId);
    if (!port) {
      return { ok: false, opened: url, errorCode: CORE_ERROR_CODES.NOT_FOUND, error: `Plugin '${opts.pluginId}' not found` };
    }
    try {
      const deviceId = parseDeviceId(opts.deviceId);
      const toolkits = await port.listTools(deviceId, { signal: opts.signal });
      const navTool = findTool(toolkits, ["navigate", "open_url"]);
      if (!navTool) {
        return {
          ok: false,
          opened: url,
          errorCode: CORE_ERROR_CODES.NOT_FOUND,
          error: `Device '${opts.pluginId}/${opts.deviceId}' exposes no navigate/open_url tool`,
        };
      }
      const res = await this.deps.toolDispatcher.dispatch({
        port,
        deviceId,
        toolkitId: navTool.toolkitId,
        toolName: navTool.spec.name,
        req: { args: { url, ...(opts.packageName ? { packageName: opts.packageName } : {}) } },
        spec: navTool.spec,
        signal: opts.signal,
      });
      return res.ok
        ? { ok: true, opened: url, route: `${navTool.toolkitId}/${navTool.spec.name}` }
        : { ok: false, opened: url, errorCode: "OPEN_URL_FAILED", error: res.error ?? res.summary ?? "Tool failed" };
    } catch (err) {
      return { ok: false, opened: url, errorCode: "OPEN_URL_FAILED", error: errorMessage(err) };
    }
  }

  async dismissSystemAlert(opts: DismissSystemAlertOptions): Promise<DismissSystemAlertResult> {
    this.invalidateWriteGen(opts.pluginId, opts.deviceId);
    const port = this.deps.pluginRegistry.getPlugin(opts.pluginId);
    if (!port) {
      return { status: "unknown", error: `Plugin '${opts.pluginId}' not found` };
    }
    try {
      const deviceId = parseDeviceId(opts.deviceId);
      const toolkits = await port.listTools(deviceId, { signal: opts.signal }).catch(() => [] as ToolkitSpec[]);
      const alertTool = findTool(toolkits, ["dismiss_system_alert", "dismiss_alert"]);
      if (!alertTool) {
        return { status: "unknown", error: `No alert dismissal tool exposed by ${opts.pluginId}/${opts.deviceId}` };
      }
      const res = await this.deps.toolDispatcher.dispatch({
        port,
        deviceId,
        toolkitId: alertTool.toolkitId,
        toolName: alertTool.spec.name,
        req: {
          args: {
            ...(opts.button ? { button: opts.button } : {}),
            ...(opts.expectedAlertText ? { expectedAlertText: opts.expectedAlertText } : {}),
          },
        },
        spec: alertTool.spec,
        signal: opts.signal,
      });
      if (!res.ok) return { status: "unknown", error: res.error ?? res.summary ?? "dismiss_system_alert failed" };
      const st = res.data?.status;
      if (st === "no_alert" || st === "dismissed" || st === "changed") {
        return {
          status: st,
          ...(typeof res.data?.alertText === "string" ? { alertText: res.data.alertText } : {}),
          ...(opts.button ? { clickedButton: opts.button } : {}),
        };
      }
      return { status: "dismissed", ...(opts.button ? { clickedButton: opts.button } : {}) };
    } catch (err) {
      return { status: "unknown", error: errorMessage(err) };
    }
  }
}
