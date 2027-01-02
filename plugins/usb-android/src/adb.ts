import { access, mkdir, readFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CORE_ERROR_CODES, OspPluginError, toJsonSchema, type InstanceConfig, type PluginLogger } from "@anyscreendive/protocol";
import { execa } from "execa";
import PQueue from "p-queue";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import { AdbSmartSocketError, resolveAdbServerEndpoint, smartDeviceExecBuffer, smartHostQuery } from "./adb-smartsocket.ts";
import { isAbortError, toErrorMessage, toUtcIsoSecond } from "./errors.ts";

export type AdbDeviceState = "device" | "unauthorized" | "no permissions" | "offline";
export type AdbDeviceKind = "usb" | "wireless" | "emulator";
export type PathResolver = string | (() => Promise<string | null> | string | null);

export async function resolveOptionalPath(resolver?: PathResolver): Promise<string | null> {
  if (!resolver) return null;
  const raw = typeof resolver === "function" ? await resolver() : resolver;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

export interface AdbDiscoveredDevice {
  readonly serial: string;
  readonly kind: AdbDeviceKind;
  readonly model: string;
  readonly state: AdbDeviceState;
  readonly isReady: boolean;
  readonly transportId?: string;
  readonly statusHint?: string;
}

export const ADB_NO_PERMISSIONS_HINT =
  "Missing Linux USB permissions for adb. Add udev rules (e.g. /etc/udev/rules.d/51-android.rules or android-sdk-platform-tools-common), run 'sudo udevadm control --reload-rules && sudo udevadm trigger', reconnect USB, then run 'adb kill-server'.";
export const ADB_UNAUTHORIZED_HINT =
  "Device is unauthorized. Unlock the Android screen and accept the USB debugging prompt.";
export const ADB_OFFLINE_HINT =
  "Device is offline. Reconnect the cable or run 'adb reconnect offline'.";

export function getAdbStateHint(state: AdbDeviceState): string | undefined {
  switch (state) {
    case "no permissions":
      return ADB_NO_PERMISSIONS_HINT;
    case "unauthorized":
      return ADB_UNAUTHORIZED_HINT;
    case "offline":
      return ADB_OFFLINE_HINT;
    default:
      return undefined;
  }
}

const HOST_LABEL_RE = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/;
const DEVICE_STATES = new Set<string>(["device", "unauthorized", "offline"]);

export const WirelessInstanceConfigSchema = z.object({
  name: z.string().trim().min(1, "Display name is required").max(80, "Display name is too long"),
  host: z
    .string()
    .trim()
    .min(1, "Host is required")
    .max(253, "Host is too long")
    .refine((v) => {
      if (!HOST_LABEL_RE.test(v) || v.includes("..")) return false;
      if (v.startsWith("[")) {
        try {
          const parsed = new URL(`http://${v}`);
          return parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
        } catch {
          return false;
        }
      }
      return true;
    }, "Host must be a valid hostname, IPv4 address, or bracketed IPv6 address"),
  port: z.coerce
    .number()
    .int("Port must be an integer")
    .min(1, "Port must be between 1 and 65535")
    .max(65535, "Port must be between 1 and 65535")
    .default(5555),
});

export type WirelessInstanceConfig = z.infer<typeof WirelessInstanceConfigSchema>;

export interface StoredWirelessDevice extends WirelessInstanceConfig {
  readonly id: string;
  readonly createdAt: string;
}

const StoredWirelessListSchema = z.object({
  devices: z.array(
    WirelessInstanceConfigSchema.extend({
      id: z.string().min(1),
      createdAt: z.string().min(1),
    }),
  ),
});

const ForwardRecordListSchema = z.object({
  forwards: z.array(
    z.object({
      serial: z.string().min(1),
      port: z.number().int().min(1).max(65535),
    }),
  ),
});

export interface ForwardRecord {
  readonly serial: string;
  readonly port: number;
}

/** OSP v1 `instanceConfigSchema` derived from `WirelessInstanceConfigSchema` via `toJsonSchema`. */
function buildWirelessInstanceConfigSchema(): InstanceConfig {
  const derived = toJsonSchema(WirelessInstanceConfigSchema);
  const props = (derived.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(derived.required) ? derived.required.map(String) : ["name", "host"];
  return {
    type: "object",
    required,
    properties: {
      name: {
        type: "string",
        title: "Display Name",
        ...(typeof props.name?.minLength === "number" ? { minLength: props.name.minLength } : {}),
        ...(typeof props.name?.maxLength === "number" ? { maxLength: props.name.maxLength } : {}),
      },
      host: {
        type: "string",
        format: "hostname",
        title: "Device Host / IP",
        ...(typeof props.host?.minLength === "number" ? { minLength: props.host.minLength } : {}),
        ...(typeof props.host?.maxLength === "number" ? { maxLength: props.host.maxLength } : {}),
      },
      port: {
        type: "number",
        title: "ADB TCP Port",
        default: typeof props.port?.default === "number" ? props.port.default : 5555,
        ...(typeof props.port?.minimum === "number" ? { minimum: props.port.minimum } : {}),
        ...(typeof props.port?.maximum === "number" ? { maximum: props.port.maximum } : {}),
      },
    },
  };
}

export const WIRELESS_INSTANCE_CONFIG_SCHEMA: InstanceConfig = buildWirelessInstanceConfigSchema();

export function formatWirelessSerial(host: string, port: number): string {
  return `${host.trim().toLowerCase()}:${port}`;
}

export function isLoopbackHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized.startsWith("127.")
  );
}

export function parseWirelessHostPort(serial: string): { host: string; port: number } | null {
  const trimmed = serial.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return null;
  const host = trimmed.slice(0, idx).trim();
  const portStr = trimmed.slice(idx + 1).trim();
  if (!host || !/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function classifyAdbSerial(serial: string): AdbDeviceKind {
  if (serial.startsWith("emulator-")) return "emulator";
  if (parseWirelessHostPort(serial) !== null || serial.includes("._adb-") || serial.includes("._tcp")) {
    return "wireless";
  }
  return "usb";
}

export function parseWirelessInstanceInput(raw: unknown): WirelessInstanceConfig {
  const parsed = WirelessInstanceConfigSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fieldErrors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path.join(".") || "config";
    fieldErrors[key] ??= issue.message;
  }
  throw new OspPluginError({
    status: 400,
    errorCode: "INVALID_INSTANCE_CONFIG",
    message: "Invalid wireless ADB device configuration",
    fieldErrors,
  });
}

const DEVICE_STATE_RANK: Record<AdbDeviceState, number> = {
  device: 4,
  unauthorized: 3,
  "no permissions": 2,
  offline: 1,
};

/**
 * Cross-platform `adb devices -l` parser supporting macOS, Linux (including two-token
 * `no permissions` udev errors), and Windows WinUSB (often omits `usb:`). When a serial
 * appears multiple times during an ADB daemon flap, prefer `device` > `unauthorized`
 * > `no permissions` > `offline`.
 */
export function parseAdbDevices(output: string): AdbDiscoveredDevice[] {
  const bySerial = new Map<string, AdbDiscoveredDevice>();
  let unknownNoPermCount = 0;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;

    let rawSerial: string;
    let typedState: AdbDeviceState;
    let meta: string[];
    const noPermMatch = line.match(/^(\S+)\s+no\s+permissions\b(.*)$/i);
    if (noPermMatch) {
      rawSerial = noPermMatch[1]!;
      typedState = "no permissions";
      meta = (noPermMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
    } else {
      const [serialToken, stateToken, ...rest] = line.split(/\s+/);
      if (!serialToken || !stateToken || !DEVICE_STATES.has(stateToken)) continue;
      rawSerial = serialToken;
      typedState = stateToken as AdbDeviceState;
      meta = rest;
    }

    if (rawSerial.startsWith("-")) continue;
    const transportId = meta.find((token) => token.startsWith("transport_id:"))?.slice(13);
    let serial = rawSerial;
    if (serial.includes("?")) {
      if (typedState !== "no permissions") continue;
      unknownNoPermCount += 1;
      serial = transportId
        ? `adb-no-permissions-${transportId}`
        : unknownNoPermCount === 1
          ? "adb-no-permissions"
          : `adb-no-permissions-${unknownNoPermCount}`;
    }

    const modelToken = meta.find((token) => token.startsWith("model:"))?.slice(6).replaceAll("_", " ");
    const statusHint = getAdbStateHint(typedState);
    const candidate: AdbDiscoveredDevice = {
      serial,
      kind: rawSerial.includes("?") ? "usb" : classifyAdbSerial(serial),
      model: modelToken && modelToken.length > 0 ? modelToken : "Android",
      state: typedState,
      isReady: typedState === "device",
      transportId,
      ...(statusHint ? { statusHint } : {}),
    };
    const existing = bySerial.get(serial);
    if (!existing || DEVICE_STATE_RANK[typedState] > DEVICE_STATE_RANK[existing.state]) {
      bySerial.set(serial, candidate);
    }
  }
  return [...bySerial.values()];
}

export function classifyAdbConnectOutput(exitCode: number, combinedOutput: string):
  | { kind: "connected" }
  | { kind: "already_connected" }
  | { kind: "offline" }
  | { kind: "failed"; message: string } {
  const lower = combinedOutput.trim().toLowerCase();
  if (lower.includes("already connected to")) return { kind: "already_connected" };
  if (lower.includes("offline")) return { kind: "offline" };
  if (exitCode === 0 && lower.includes("connected to")) return { kind: "connected" };
  return { kind: "failed", message: combinedOutput.trim() || `adb connect exited with code ${exitCode}` };
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findBinaryOnPath(name: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates = platform === "win32" && !name.toLowerCase().endsWith(".exe") ? [`${name}.exe`, name] : [name];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (await isExecutableFile(full)) return full;
    }
  }
  return null;
}

export const ADB_ENV_KEYS = ["ADB_PATH", "ANYSCREENDIVE_ADB_PATH", "ANDROID_ADB_BIN", "ADB_BIN"] as const;

export function resolveAdbEnvCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  for (const key of ADB_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val) candidates.push(val);
  }
  return candidates;
}

/** Resolves `adb` across macOS, Linux, and Windows without platform restrictions. */
export async function resolveAdbPath(platform: NodeJS.Platform = process.platform): Promise<string | null> {
  for (const candidate of resolveAdbEnvCandidates(process.env)) {
    if (await isExecutableFile(candidate)) return candidate;
    if (!candidate.includes("/") && !candidate.includes("\\")) {
      const resolved = await findBinaryOnPath(candidate, platform);
      if (resolved) return resolved;
    }
  }

  const fromPath = await findBinaryOnPath("adb", platform);
  if (fromPath) return fromPath;

  const home = os.homedir();
  const sdkCandidates: string[] = [];
  for (const envKey of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
    const val = process.env[envKey]?.trim();
    if (val) sdkCandidates.push(path.join(val, "platform-tools", platform === "win32" ? "adb.exe" : "adb"));
  }
  if (platform === "darwin") {
    sdkCandidates.push(
      path.join(home, "Library", "Android", "sdk", "platform-tools", "adb"),
      "/opt/homebrew/bin/adb",
      "/usr/local/bin/adb",
    );
  } else if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) sdkCandidates.push(path.join(localAppData, "Android", "Sdk", "platform-tools", "adb.exe"));
    sdkCandidates.push(path.join(home, "AppData", "Local", "Android", "Sdk", "platform-tools", "adb.exe"));
  } else {
    sdkCandidates.push(
      path.join(home, "Android", "Sdk", "platform-tools", "adb"),
      "/usr/lib/android-sdk/platform-tools/adb",
      "/usr/local/bin/adb",
      "/usr/bin/adb",
    );
  }

  for (const candidate of sdkCandidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Atomically persists user-added wireless ADB instances in the plugin's private dataDir. */
export class WirelessInstanceStore {
  private readonly dataDir: string;
  private readonly filePath: string;
  private readonly writeQueue = new PQueue({ concurrency: 1 });
  private items: StoredWirelessDevice[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "wireless-devices.json");
  }

  load(): Promise<StoredWirelessDevice[]> {
    return this.writeQueue.add(
      async () => {
        try {
          const raw = await readFile(this.filePath, "utf8");
          const parsed = StoredWirelessListSchema.safeParse(JSON.parse(raw));
          this.items = parsed.success ? parsed.data.devices : [];
        } catch {
          this.items = [];
        }
        return this.list();
      },
      { throwOnTimeout: true },
    );
  }

  list(): StoredWirelessDevice[] {
    return this.items.map((item) => ({ ...item }));
  }

  get(id: string): StoredWirelessDevice | undefined {
    return this.items.find((item) => item.id === id);
  }

  upsert(config: WirelessInstanceConfig): Promise<StoredWirelessDevice> {
    return this.writeQueue.add(
      async () => {
        const id = formatWirelessSerial(config.host, config.port);
        const existing = this.items.find((item) => item.id === id);
        const record: StoredWirelessDevice = {
          ...config,
          host: config.host.trim().toLowerCase(),
          id,
          createdAt: existing?.createdAt ?? toUtcIsoSecond(),
        };
        const next = [...this.items.filter((item) => item.id !== id), record];
        await this.save(next);
        this.items = next;
        return record;
      },
      { throwOnTimeout: true },
    );
  }

  remove(id: string): Promise<boolean> {
    return this.writeQueue.add(
      async () => {
        const next = this.items.filter((item) => item.id !== id);
        if (next.length === this.items.length) return false;
        await this.save(next);
        this.items = next;
        return true;
      },
      { throwOnTimeout: true },
    );
  }

  private async save(devices: StoredWirelessDevice[]): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await writeFileAtomic(this.filePath, `${JSON.stringify({ devices }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}

export interface AdbExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Thin `execa`-backed ADB client with active `adb forward` persistence and cleanup. */
export class AdbClient {
  private readonly dataDir: string;
  private readonly forwardsFile: string;
  private readonly adbPathResolver?: PathResolver;
  private readonly logger?: Pick<PluginLogger, "warn">;
  private readonly forwardsQueue = new PQueue({ concurrency: 1 });
  private readonly activeForwards = new Map<string, ForwardRecord>();
  private cachedAdbPath: string | null = null;

  constructor(dataDir: string, opts: { readonly adbPath?: PathResolver; readonly logger?: Pick<PluginLogger, "warn"> } = {}) {
    this.dataDir = dataDir;
    this.forwardsFile = path.join(dataDir, "active-forwards.json");
    this.adbPathResolver = opts.adbPath;
    this.logger = opts.logger;
  }

  private shouldUseSmartSocket(): boolean {
    return (
      this.adbPathResolver === undefined &&
      resolveAdbEnvCandidates(process.env).length === 0 &&
      resolveAdbServerEndpoint(process.env) !== null
    );
  }

  private async resolveAdb(): Promise<string | null> {
    const custom = await resolveOptionalPath(this.adbPathResolver);
    if (custom) return custom;
    if (this.cachedAdbPath && (await isExecutableFile(this.cachedAdbPath))) return this.cachedAdbPath;
    const resolved = await resolveAdbPath();
    if (resolved) this.cachedAdbPath = resolved;
    return resolved;
  }

  async requireAdbPath(): Promise<string> {
    const resolved = await this.resolveAdb();
    if (!resolved) {
      throw new OspPluginError({
        status: 503,
        errorCode: "ADB_NOT_FOUND",
        message:
          "Android platform-tools (adb) not found. Install Android SDK platform-tools or set ADB_PATH (or ANYSCREENDIVE_ADB_PATH / ANDROID_ADB_BIN / ADB_BIN).",
      });
    }
    return resolved;
  }

  async exec(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<AdbExecResult> {
    const adb = await this.requireAdbPath();
    const res = await execa(adb, args, {
      timeout: opts.timeoutMs ?? 6_000,
      cancelSignal: opts.signal,
      reject: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (res.isCanceled) {
      const err = new Error(`adb ${args[0] ?? ""} aborted`);
      err.name = "AbortError";
      throw err;
    }
    return {
      exitCode: res.exitCode ?? 1,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  async execBuffer(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{
    exitCode: number;
    stdout: Uint8Array;
    stderr: string;
  }> {
    const adb = await this.requireAdbPath();
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const res = await execa(adb, args, {
      timeout: timeoutMs,
      cancelSignal: opts.signal,
      reject: false,
      windowsHide: true,
      encoding: "buffer",
    });
    if (res.timedOut) {
      throw new OspPluginError({
        status: 504,
        errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
        message: `adb ${args.slice(0, 4).join(" ")} timed out after ${timeoutMs}ms`,
        outcomeUnknown: false,
      });
    }
    if (res.isCanceled) {
      const err = new Error(`adb ${args[0] ?? ""} aborted`);
      err.name = "AbortError";
      throw err;
    }
    return {
      exitCode: res.exitCode ?? 1,
      stdout: res.stdout,
      stderr: Buffer.from(res.stderr).toString("utf8"),
    };
  }

  async execDevice(serial: string, args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<AdbExecResult> {
    return this.exec(["-s", serial, ...args], opts);
  }

  async execDeviceCommand(
    serial: string,
    service: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    if (this.shouldUseSmartSocket()) {
      try {
        const stdout = await smartDeviceExecBuffer(serial, service, { timeoutMs, signal: opts.signal });
        return { exitCode: 0, stdout, stderr: "" };
      } catch (err) {
        if (isAbortError(err)) throw err;
        if (err instanceof AdbSmartSocketError && err.kind === "timeout") {
          throw new OspPluginError({
            status: 504,
            errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            message: `adb ${service} timed out after ${timeoutMs}ms`,
            outcomeUnknown: false,
          });
        }
      }
    }
    if (service.startsWith("exec:")) {
      return this.execBuffer(["-s", serial, "exec-out", service.slice(5)], opts);
    }
    if (service.startsWith("shell:")) {
      return this.execBuffer(["-s", serial, "shell", service.slice(6)], opts);
    }
    throw new OspPluginError({
      status: 500,
      errorCode: "ADB_ERROR",
      message: `Unsupported ADB device service fallback: ${service}`,
    });
  }

  async execRawScreenCap(
    serial: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    return this.execDeviceCommand(serial, "exec:screencap", opts);
  }

  async forwardTcp(
    serial: string,
    local: string,
    remote: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<number> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    if (this.shouldUseSmartSocket()) {
      try {
        const reply = await smartHostQuery(`host-serial:${serial}:forward:${local};${remote}`, {
          timeoutMs,
          signal: opts.signal,
          responseMode: "forward",
        });
        const port = Number.parseInt(reply.trim(), 10);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
        if (local.startsWith("tcp:") && local !== "tcp:0") {
          const fixed = Number.parseInt(local.slice(4), 10);
          if (Number.isInteger(fixed) && fixed >= 1 && fixed <= 65535) return fixed;
        }
      } catch (err) {
        if (isAbortError(err)) throw err;
        if (err instanceof AdbSmartSocketError && err.kind === "timeout") {
          throw new OspPluginError({
            status: 504,
            errorCode: CORE_ERROR_CODES.PLUGIN_TIMEOUT,
            message: `adb forward timed out after ${timeoutMs}ms`,
            outcomeUnknown: false,
          });
        }
      }
    }
    const fwd = await this.execDevice(serial, ["forward", local, remote], { timeoutMs, signal: opts.signal });
    if (fwd.exitCode !== 0) {
      throw new OspPluginError({
        status: 500,
        errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
        message: fwd.stderr.trim() || "adb forward failed",
      });
    }
    const port = Number.parseInt(fwd.stdout.trim(), 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    if (local.startsWith("tcp:") && local !== "tcp:0") {
      const fixed = Number.parseInt(local.slice(4), 10);
      if (Number.isInteger(fixed) && fixed >= 1 && fixed <= 65535) return fixed;
    }
    throw new OspPluginError({
      status: 500,
      errorCode: CORE_ERROR_CODES.INTERNAL_ERROR,
      message: `Invalid forwarded port: ${fwd.stdout.trim()}`,
    });
  }

  async listDevices(signal?: AbortSignal): Promise<AdbDiscoveredDevice[]> {
    if (this.shouldUseSmartSocket()) {
      try {
        const raw = await smartHostQuery("host:devices-l", {
          timeoutMs: 4_000,
          signal,
          responseMode: "string",
        });
        return parseAdbDevices(raw);
      } catch (err) {
        if (isAbortError(err)) throw err;
      }
    }
    const adb = await this.resolveAdb();
    if (!adb) return [];
    const res = await execa(adb, ["devices", "-l"], {
      timeout: 4_000,
      cancelSignal: signal,
      reject: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (res.exitCode !== 0) {
      throw new OspPluginError({
        status: 500,
        errorCode: "ADB_ERROR",
        message: res.stderr.trim() || "adb devices -l failed",
      });
    }
    return parseAdbDevices(res.stdout);
  }

  async connectWireless(serial: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? 4_000;
    const res = await this.exec(["connect", serial], { timeoutMs, signal: opts.signal });
    const outcome = classifyAdbConnectOutput(res.exitCode, `${res.stdout}\n${res.stderr}`);
    if (outcome.kind === "connected" || outcome.kind === "already_connected") return true;
    if (outcome.kind === "offline") {
      await this.exec(["disconnect", serial], { timeoutMs: 2_500 }).catch(() => {});
      const retry = await this.exec(["connect", serial], { timeoutMs, signal: opts.signal });
      const retryOutcome = classifyAdbConnectOutput(retry.exitCode, `${retry.stdout}\n${retry.stderr}`);
      return retryOutcome.kind === "connected" || retryOutcome.kind === "already_connected";
    }
    return false;
  }

  async disconnectWireless(serial: string): Promise<void> {
    await this.exec(["disconnect", serial], { timeoutMs: 3_000 }).catch(() => {});
  }

  async pruneOfflineAndReconnect(serials: readonly string[], signal?: AbortSignal): Promise<void> {
    const adb = await this.resolveAdb();
    if (!adb) return;
    const managed = new Set(serials);
    try {
      const devices = await this.listDevices(signal);
      for (const dev of devices) {
        if (dev.kind === "wireless" && dev.state === "offline" && !isLoopbackHostname(parseWirelessHostPort(dev.serial)?.host ?? "")) {
          await this.disconnectWireless(dev.serial);
          if (!managed.has(dev.serial)) {
            await this.connectWireless(dev.serial, { timeoutMs: 3_000, signal }).catch(() => {});
          }
        }
      }
    } catch {
      return;
    }
    for (const serial of serials) {
      if (signal?.aborted) return;
      const hp = parseWirelessHostPort(serial);
      if (!hp || isLoopbackHostname(hp.host)) continue;
      const probe = await this.execDevice(serial, ["shell", "true"], { timeoutMs: 2_000, signal }).catch(() => null);
      if (probe?.exitCode === 0) continue;
      await this.disconnectWireless(serial);
      await this.connectWireless(serial, { timeoutMs: 4_000, signal }).catch(() => {});
    }
  }

  trackForward(serial: string, port: number): Promise<void> {
    return this.forwardsQueue.add(async () => {
      this.activeForwards.set(forwardKey(serial, port), { serial, port });
      await this.writeForwardsUnlocked();
    });
  }

  private async removeForwardBestEffort(serial: string, port: number, timeoutMs: number): Promise<boolean> {
    if (this.shouldUseSmartSocket()) {
      try {
        await smartHostQuery(`host-serial:${serial}:killforward:tcp:${port}`, {
          timeoutMs,
          responseMode: "status",
        });
        return true;
      } catch {
        // Fall through to execa CLI removal.
      }
    }
    const res = await this.execDevice(serial, ["forward", "--remove", `tcp:${port}`], { timeoutMs }).catch(() => null);
    return res !== null && res.exitCode === 0;
  }

  async removeForward(serial: string, port: number): Promise<void> {
    await this.forwardsQueue.add(async () => {
      this.activeForwards.delete(forwardKey(serial, port));
    });
    await this.removeForwardBestEffort(serial, port, 2_500);
    await this.persistForwards();
  }

  /** Reconciles any stale `adb forward` mappings persisted by a previous crashed run. */
  async cleanupStaleForwards(): Promise<number> {
    const stale = await this.forwardsQueue.add(
      async (): Promise<ForwardRecord[] | null> => {
        let records: ForwardRecord[] = [];
        try {
          const raw = await readFile(this.forwardsFile, "utf8");
          const parsed = ForwardRecordListSchema.safeParse(JSON.parse(raw));
          if (parsed.success) records = parsed.data.forwards;
        } catch {
          return null;
        }
        if (records.length === 0) return null;
        return records.filter((rec) => !this.activeForwards.has(forwardKey(rec.serial, rec.port)));
      },
      { throwOnTimeout: true },
    );
    if (!stale) return 0;
    let removed = 0;
    for (const rec of stale) {
      if (await this.removeForwardBestEffort(rec.serial, rec.port, 2_000)) removed += 1;
    }
    await this.persistForwards();
    return removed;
  }

  async removeAllTrackedForwards(): Promise<void> {
    const records = await this.forwardsQueue.add(
      async () => {
        const snapshot = [...this.activeForwards.values()];
        this.activeForwards.clear();
        return snapshot;
      },
      { throwOnTimeout: true },
    );
    await Promise.allSettled(
      records.map((rec) => this.removeForwardBestEffort(rec.serial, rec.port, 2_000)),
    );
    await this.persistForwards();
  }

  private persistForwards(): Promise<void> {
    return this.forwardsQueue.add(() => this.writeForwardsUnlocked());
  }

  private async writeForwardsUnlocked(): Promise<void> {
    try {
      await mkdir(this.dataDir, { recursive: true });
      const forwards = [...this.activeForwards.values()];
      await writeFileAtomic(this.forwardsFile, `${JSON.stringify({ forwards })}\n`, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      const msg = `Failed to persist active adb forwards to ${this.forwardsFile}: ${toErrorMessage(err)}`;
      if (this.logger) this.logger.warn(msg);
      else console.warn(msg);
    }
  }
}

function forwardKey(serial: string, port: number): string {
  return `${serial}#${port}`;
}
