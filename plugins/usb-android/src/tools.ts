import { access, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { OspPluginError, toJsonSchema, type ToolCallResponse, type ToolkitSpec } from "@anyscreendive/protocol";
import { z } from "zod";
import type { AdbClient } from "./adb.ts";

export const TOOLKIT_ID = "usb-android";

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const INSTALLED_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const ACTIVITY_RE = /^[A-Za-z0-9_.$]+$/;
const BLOCKED_URL_SCHEMES = new Set(["intent:", "file:", "content:", "javascript:", "data:", "vbscript:"]);

export function isAllowedOpenUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const proto = parsed.protocol.toLowerCase();
    return /^[a-z][a-z0-9+.-]*:$/.test(proto) && proto.length > 1 && !BLOCKED_URL_SCHEMES.has(proto);
  } catch {
    return false;
  }
}

export function validateApkPathInput(rawPath: string): { ok: true; resolved: string } | { ok: false; error: string } {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\r") || rawPath.includes("\n")) {
    return { ok: false, error: "Invalid APK path characters" };
  }
  if (rawPath.split(/[\\/]/).includes("..")) {
    return { ok: false, error: "APK path must not contain '..' traversal segments" };
  }
  if (path.extname(rawPath).toLowerCase() !== ".apk") {
    return { ok: false, error: "APK path must end with .apk" };
  }
  return { ok: true, resolved: path.resolve(rawPath) };
}

export const InstallAppArgsSchema = z.object({
  apkPath: z.string().trim().min(1),
  replace: z.boolean().default(true),
  grantPermissions: z.boolean().default(false),
});

const OpenAppArgsSchema = z.object({
  packageName: z.string().trim().regex(PACKAGE_RE, "Invalid Android package name"),
  activity: z.string().trim().regex(ACTIVITY_RE, "Invalid Android activity name").optional(),
});

export const OpenUrlArgsSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .refine(isAllowedOpenUrl, "Must be a valid URL or safe deep link (blocked: intent/file/content/javascript/data/vbscript)"),
});

export const ListInstalledAppsArgsSchema = z.object({
  includeSystem: z.boolean().default(false),
  query: z.string().trim().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

export interface ParsedPackageList {
  readonly packages: string[];
  readonly total: number;
  readonly truncated: boolean;
  readonly includeSystem: boolean;
}

export function parseInstalledPackages(
  stdout: string,
  opts: { includeSystem?: boolean; query?: string; limit?: number } = {},
): ParsedPackageList {
  const includeSystem = opts.includeSystem ?? false;
  const limit = Math.max(1, Math.min(200, Math.trunc(opts.limit ?? 50)));
  const normalizedQuery = opts.query?.trim().toLowerCase() ?? "";
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("package:")) continue;
    const pkg = line.slice("package:".length).trim();
    if (!pkg || !INSTALLED_PACKAGE_RE.test(pkg)) continue;
    if (normalizedQuery && !pkg.toLowerCase().includes(normalizedQuery)) continue;
    seen.add(pkg);
  }
  const sorted = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const packages = sorted.slice(0, limit);
  return {
    packages,
    total: sorted.length,
    truncated: sorted.length > packages.length,
    includeSystem,
  };
}

const AdbShellInfoArgsSchema = z.object({});

export function parseResolvedActivity(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (/^[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z0-9_.$]+$/.test(line)) {
      return line;
    }
  }
  return null;
}

const COMPONENT_RE = /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)/;

export interface ParsedFocusInfo {
  readonly packageName: string;
  readonly activity: string;
  readonly component: string;
}

const FOCUS_ENTRY_RE = /\b(mCurrentFocus|mFocusedApp)=([\s\S]*?)(?=\b(?:mCurrentFocus|mFocusedApp)=|$)/g;

export function parseFocusedWindow(rawFocus: string): ParsedFocusInfo | null {
  const text = rawFocus.trim();
  if (!text) return null;
  const currentSegments: string[] = [];
  const appSegments: string[] = [];
  for (const match of text.matchAll(FOCUS_ENTRY_RE)) {
    const value = match[2]?.trim();
    if (!value) continue;
    if (match[1] === "mCurrentFocus") currentSegments.push(value);
    else appSegments.push(value);
  }
  const segments =
    currentSegments.length > 0 || appSegments.length > 0 ? [...currentSegments, ...appSegments] : [text];
  for (const seg of segments) {
    const m = COMPONENT_RE.exec(seg);
    if (m?.[1] && m[2]) {
      return { packageName: m[1], activity: m[2], component: `${m[1]}/${m[2]}` };
    }
  }
  return null;
}

function quotePosixArg(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function formatZodIssues(issues: readonly { path: readonly (string | number)[]; message: string }[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "arguments"}: ${issue.message}`)
    .join("; ");
}

export const ANDROID_USB_TOOLKIT: ToolkitSpec = {
  toolkitId: TOOLKIT_ID,
  promptInstructions:
    "Prefer install_app, open_app, open_url, list_installed_apps, and adb_shell_info for deterministic Android setup and inspection before falling back to UI taps.",
  splitterHints: [
    "When a task specifies a URL or deep link to open, prefer open_url",
    "When a task asks to launch an app by package name, prefer open_app",
    "When checking installed apps or resolving a package name, use list_installed_apps",
    "When inspecting device model, Android version, screen size, or foreground activity, use adb_shell_info",
  ],
  tools: [
    {
      name: "install_app",
      description: "Install a local APK file on the Android device via adb install",
      params: toJsonSchema(InstallAppArgsSchema),
      timeoutMs: 120_000,
      readOnly: false,
      idempotent: true,
      writeAction: true,
    },
    {
      name: "open_app",
      description: "Launch an installed Android app by package name (and optional activity)",
      params: toJsonSchema(OpenAppArgsSchema),
      timeoutMs: 15_000,
      readOnly: false,
      idempotent: true,
      writeAction: false,
      isSetupTool: true,
    },
    {
      name: "open_url",
      description: "Open an HTTP/HTTPS URL or app deep link on the Android device",
      params: toJsonSchema(OpenUrlArgsSchema),
      timeoutMs: 15_000,
      readOnly: false,
      idempotent: true,
      writeAction: false,
      isSetupTool: true,
      metaArgBindings: { url: "target_url" },
    },
    {
      name: "list_installed_apps",
      description:
        "List installed Android package names (third-party by default, optionally including system apps) with optional substring filter",
      params: toJsonSchema(ListInstalledAppsArgsSchema),
      timeoutMs: 10_000,
      readOnly: true,
      idempotent: true,
      writeAction: false,
    },
    {
      name: "adb_shell_info",
      description: "Return Android model, release, SDK level, ABI, screen size, density, and foreground activity",
      params: toJsonSchema(AdbShellInfoArgsSchema),
      timeoutMs: 10_000,
      readOnly: true,
      idempotent: true,
      writeAction: false,
    },
  ],
};

export async function executeAndroidTool(opts: {
  adb: AdbClient;
  serial: string;
  toolkitId: string;
  toolName: string;
  args: unknown;
  signal?: AbortSignal;
}): Promise<ToolCallResponse> {
  if (opts.toolkitId !== TOOLKIT_ID) {
    throw new OspPluginError({ status: 404, errorCode: "TOOLKIT_NOT_FOUND", message: `Unknown toolkit: ${opts.toolkitId}` });
  }

  switch (opts.toolName) {
    case "install_app": {
      const parsed = InstallAppArgsSchema.safeParse(opts.args);
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid install_app arguments",
          data: {},
          error: formatZodIssues(parsed.error.issues),
          fatal: false,
        };
      }
      const pathCheck = validateApkPathInput(parsed.data.apkPath);
      if (!pathCheck.ok) {
        return {
          ok: false,
          summary: `Invalid APK path: ${parsed.data.apkPath}`,
          data: { apkPath: parsed.data.apkPath },
          error: pathCheck.error,
          fatal: false,
        };
      }
      let resolvedApkPath: string;
      try {
        resolvedApkPath = await realpath(pathCheck.resolved);
        const st = await stat(resolvedApkPath);
        if (!st.isFile() || path.extname(resolvedApkPath).toLowerCase() !== ".apk") {
          return {
            ok: false,
            summary: `Invalid APK target: ${parsed.data.apkPath}`,
            data: { apkPath: parsed.data.apkPath },
            error: "APK target must be a regular .apk file",
            fatal: false,
          };
        }
        if (process.platform !== "win32" && (st.mode & 0o002) !== 0) {
          return {
            ok: false,
            summary: `Unsafe APK permissions: ${parsed.data.apkPath}`,
            data: { apkPath: parsed.data.apkPath },
            error: "Refusing to install a world-writable APK file",
            fatal: false,
          };
        }
        await access(resolvedApkPath, fsConstants.R_OK);
      } catch {
        return {
          ok: false,
          summary: `APK not readable: ${parsed.data.apkPath}`,
          data: { apkPath: parsed.data.apkPath },
          error: `APK file does not exist or is not readable: ${parsed.data.apkPath}`,
          fatal: false,
        };
      }
      const adbArgs = ["-s", opts.serial, "install"];
      if (parsed.data.replace) adbArgs.push("-r");
      if (parsed.data.grantPermissions) adbArgs.push("-g");
      adbArgs.push(resolvedApkPath);
      const res = await opts.adb.exec(adbArgs, { timeoutMs: 118_000, signal: opts.signal });
      const ok = res.exitCode === 0 && !res.stdout.includes("Failure [");
      return {
        ok,
        summary: ok ? `Installed ${parsed.data.apkPath}` : `Failed to install ${parsed.data.apkPath}`,
        data: { stdout: res.stdout.trim(), stderr: res.stderr.trim() },
        error: ok ? null : res.stderr.trim() || res.stdout.trim() || `adb install exited ${res.exitCode}`,
        fatal: false,
      };
    }

    case "open_app": {
      const parsed = OpenAppArgsSchema.safeParse(opts.args);
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid open_app arguments",
          data: {},
          error: formatZodIssues(parsed.error.issues),
          fatal: false,
        };
      }
      const { packageName, activity } = parsed.data;
      let resolvedComponent = activity ? `${packageName}/${activity}` : null;
      if (!resolvedComponent) {
        const resolved = await opts.adb.execDevice(
          opts.serial,
          ["shell", "cmd", "package", "resolve-activity", "--brief", packageName],
          { timeoutMs: 5_000, signal: opts.signal },
        );
        if (resolved.exitCode === 0) {
          resolvedComponent = parseResolvedActivity(resolved.stdout);
        }
      }
      if (!resolvedComponent) {
        return {
          ok: false,
          summary: `No launchable activity found for ${packageName}`,
          data: { packageName, activity: null },
          error: `Could not resolve launcher activity for ${packageName}`,
          fatal: false,
        };
      }
      const res = await opts.adb.execDevice(
        opts.serial,
        ["shell", "am", "start", "-n", quotePosixArg(resolvedComponent)],
        { timeoutMs: 13_000, signal: opts.signal },
      );
      const ok = res.exitCode === 0 && !res.stdout.includes("Error:") && !res.stdout.includes("does not exist");
      return {
        ok,
        summary: ok ? `Launched ${packageName}` : `Failed to launch ${packageName}`,
        data: { packageName, activity: resolvedComponent, stdout: res.stdout.trim() },
        error: ok ? null : res.stderr.trim() || res.stdout.trim() || `launch exited ${res.exitCode}`,
        fatal: false,
      };
    }

    case "open_url": {
      const parsed = OpenUrlArgsSchema.safeParse(opts.args);
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid open_url arguments",
          data: {},
          error: formatZodIssues(parsed.error.issues),
          fatal: false,
        };
      }
      const res = await opts.adb.execDevice(
        opts.serial,
        ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", quotePosixArg(parsed.data.url)],
        { timeoutMs: 13_000, signal: opts.signal },
      );
      const ok = res.exitCode === 0 && !res.stdout.includes("Error:");
      return {
        ok,
        summary: ok ? `Opened ${parsed.data.url}` : `Failed to open ${parsed.data.url}`,
        data: { url: parsed.data.url, stdout: res.stdout.trim() },
        error: ok ? null : res.stderr.trim() || res.stdout.trim() || `open_url exited ${res.exitCode}`,
        fatal: false,
      };
    }

    case "list_installed_apps": {
      const parsed = ListInstalledAppsArgsSchema.safeParse(opts.args ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          summary: "Invalid list_installed_apps arguments",
          data: {},
          error: formatZodIssues(parsed.error.issues),
          fatal: false,
        };
      }
      const { includeSystem, query, limit } = parsed.data;
      const cmd = includeSystem ? ["shell", "pm", "list", "packages"] : ["shell", "pm", "list", "packages", "-3"];
      const res = await opts.adb.execDevice(opts.serial, cmd, {
        timeoutMs: 9_000,
        signal: opts.signal,
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          summary: "Failed to list installed apps",
          data: {},
          error: res.stderr.trim() || res.stdout.trim() || `pm list packages exited ${res.exitCode}`,
          fatal: false,
        };
      }
      const result = parseInstalledPackages(res.stdout, { includeSystem, query, limit });
      const scopeLabel = includeSystem ? "" : "third-party ";
      const filterLabel = query ? ` matching "${query}"` : "";
      const truncLabel = result.truncated ? ` (showing ${result.packages.length})` : "";
      return {
        ok: true,
        summary: `${result.total} ${scopeLabel}app(s)${filterLabel}${truncLabel}`,
        data: { ...result },
        error: null,
        fatal: false,
      };
    }

    case "adb_shell_info": {
      const infoCmd = [
        "echo MODEL=$(getprop ro.product.model)",
        "echo RELEASE=$(getprop ro.build.version.release)",
        "echo SDK=$(getprop ro.build.version.sdk)",
        "echo ABI=$(getprop ro.product.cpu.abi)",
        "echo SIZE=$(wm size | tail -n 1)",
        "echo DENSITY=$(wm density | tail -n 1)",
        "echo \"FOCUS=$(dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp' | head -n 24 | tr '\\r\\n' '  ')\"",
      ].join("; ");
      const res = await opts.adb.execDevice(opts.serial, ["shell", infoCmd], {
        timeoutMs: 9_000,
        signal: opts.signal,
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          summary: "Failed to query adb_shell_info",
          data: {},
          error: res.stderr.trim() || `adb_shell_info exited ${res.exitCode}`,
          fatal: false,
        };
      }
      const fields: Record<string, string> = {};
      for (const line of res.stdout.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) fields[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
      }
      const { focus: rawFocus, ...restFields } = fields;
      const focused = parseFocusedWindow(rawFocus ?? "");
      return {
        ok: true,
        summary: `${fields.model || "Android"} (Android ${fields.release || "?"}, SDK ${fields.sdk || "?"})${focused ? ` · ${focused.component}` : ""}`,
        data: {
          ...restFields,
          focus: focused ? focused.component : null,
          packageName: focused?.packageName ?? null,
          activity: focused?.activity ?? null,
        },
        error: null,
        fatal: false,
      };
    }

    default:
      throw new OspPluginError({ status: 404, errorCode: "TOOL_NOT_FOUND", message: `Unknown tool: ${opts.toolName}` });
  }
}
