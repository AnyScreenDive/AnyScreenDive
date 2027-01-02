import { access, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { OSP_TOOL_ERROR_CODES, OspPluginError, toJsonSchema, type ToolCallResponse, type ToolkitSpec } from "@anyscreendive/protocol";
import { z } from "zod";
import type { AdbClient } from "./adb.ts";
import type { DeviceClipboardSnapshot } from "./scrcpy-stream.ts";

export const TOOLKIT_ID = "usb-android";

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const INSTALLED_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const ACTIVITY_RE = /^[A-Za-z0-9_.$]+$/;
const BLOCKED_URL_SCHEMES = new Set(["intent:", "file:", "content:", "javascript:", "data:", "vbscript:"]);
const NETWORK_OPEN_URL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

export function isAllowedOpenUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const proto = parsed.protocol.toLowerCase();
    return /^[a-z][a-z0-9+.-]*:$/.test(proto) && proto.length > 1 && !BLOCKED_URL_SCHEMES.has(proto);
  } catch {
    return false;
  }
}

export function isBlockedLoopbackOpenUrl(rawUrl: string): { blocked: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { blocked: false };
  }
  if (!NETWORK_OPEN_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
    return { blocked: false };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    return { blocked: true, reason: "localhost loopback host" };
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
    return { blocked: true, reason: "IPv4 loopback address" };
  }
  if (host === "0.0.0.0") {
    return { blocked: true, reason: "IPv4 unspecified address" };
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return { blocked: true, reason: "IPv6 loopback address" };
  }
  if (host === "::" || host === "0:0:0:0:0:0:0:0") {
    return { blocked: true, reason: "IPv6 unspecified address" };
  }
  const mappedPrefix = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(.+)$/.exec(host);
  if (mappedPrefix) {
    const tail = mappedPrefix[1] ?? "";
    if (tail === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(tail)) {
      return { blocked: true, reason: "IPv4-mapped IPv6 loopback/unspecified address" };
    }
    const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexPair) {
      const hi = Number.parseInt(hexPair[1] ?? "", 16);
      const lo = Number.parseInt(hexPair[2] ?? "", 16);
      if ((hi >= 0x7f00 && hi <= 0x7fff) || (hi === 0 && lo === 0)) {
        return { blocked: true, reason: "IPv4-mapped IPv6 loopback/unspecified address" };
      }
    }
  }
  return { blocked: false };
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
const GetForegroundAppArgsSchema = z.object({});
const GetClipboardArgsSchema = z.object({});

export const FOREGROUND_SNAPSHOT_MARKERS = {
  window: "---ASD_WINDOW---",
  ime: "---ASD_IME---",
} as const;

export const FOREGROUND_DUMP_CMD = [
  `echo ${FOREGROUND_SNAPSHOT_MARKERS.window}`,
  "dumpsys window 2>/dev/null | grep -E 'Window #[0-9]+ |mCurrentFocus=|mFocusedApp=|mHoldScreenWindow=|FLAG_SECURE|isStatusBarKeyguard=|isKeyguardShowing=|mShowingLockscreen=|mKeyguardShowing=|KeyguardServiceDelegate|showing=|mShowing=|mAttrs=|fl='",
  `echo ${FOREGROUND_SNAPSHOT_MARKERS.ime}`,
  "dumpsys input_method 2>/dev/null | grep -E 'mInputShown=' | head -n 8",
].join("; ");

const CLIPBOARD_UNAVAILABLE_HINT =
  "Clipboard read is unavailable on this device or session; inspect visible screen text instead.";

export interface ForegroundAndImeSnapshot {
  readonly packageName: string | null;
  readonly activity: string | null;
  readonly component: string | null;
  readonly focusedWindow: string | null;
  readonly focusedApp: string | null;
  readonly isKeyguardShowing: boolean;
  readonly isSecureWindow: boolean;
  readonly imeShown: boolean;
}

const FLAG_SECURE_RE = /\bFLAG_SECURE\b|\bfl=[^\r\n]*\bSECURE\b|\bisSecure\s*=\s*true\b/i;
const FLAG_HEX_RE = /\bfl=(?:0x)?([0-9a-f]{4,8})(?=\s|$|[)}])/gi;
const KEYGUARD_TRUE_RE = /\b(?:isKeyguardShowing|isStatusBarKeyguard|mShowingLockscreen|mKeyguardShowing)\s*=\s*true\b/i;
const KEYGUARD_FALSE_RE = /\b(?:isKeyguardShowing|isStatusBarKeyguard|mShowingLockscreen|mKeyguardShowing)\s*=\s*false\b/i;

function hasSecureFlag(text: string): boolean {
  if (FLAG_SECURE_RE.test(text)) return true;
  for (const match of text.matchAll(FLAG_HEX_RE)) {
    const bits = Number.parseInt(match[1]!, 16);
    if ((bits & 0x2000) !== 0) return true;
  }
  return false;
}

function detectKeyguard(windowSection: string, focusedWindow: string | null): boolean {
  if (KEYGUARD_TRUE_RE.test(windowSection)) return true;
  const lines = windowSection.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/KeyguardServiceDelegate/.test(lines[i]!)) continue;
    const block = lines.slice(i, i + 8).join("\n");
    if (/\bm?showing\s*=\s*true\b/i.test(block)) return true;
  }
  if (!KEYGUARD_FALSE_RE.test(windowSection) && focusedWindow && /keyguard/i.test(focusedWindow)) {
    return true;
  }
  return false;
}

/**
 * Pure parser for combined `dumpsys window` + `dumpsys input_method` output separated by
 * `FOREGROUND_SNAPSHOT_MARKERS`. Safe when markers are absent (single-string inputs).
 */
export function parseForegroundAndImeSnapshot(output: string): ForegroundAndImeSnapshot {
  const windowIdx = output.indexOf(FOREGROUND_SNAPSHOT_MARKERS.window);
  const imeIdx = output.indexOf(FOREGROUND_SNAPSHOT_MARKERS.ime);

  const windowSection =
    imeIdx >= 0
      ? output.slice(windowIdx >= 0 ? windowIdx + FOREGROUND_SNAPSHOT_MARKERS.window.length : 0, imeIdx)
      : windowIdx >= 0
        ? output.slice(windowIdx + FOREGROUND_SNAPSHOT_MARKERS.window.length)
        : output;
  const imeSection = imeIdx >= 0 ? output.slice(imeIdx + FOREGROUND_SNAPSHOT_MARKERS.ime.length) : output;

  const focusMatches = [...windowSection.matchAll(FOCUS_ENTRY_RE)];
  const nonNullFocusValues = (kind: "mCurrentFocus" | "mFocusedApp") =>
    focusMatches
      .filter((m) => m[1] === kind)
      .map((m) => (m[2] ?? "").split(/\r?\n/, 1)[0]!.trim())
      .filter((v) => v.length > 0 && v.toLowerCase() !== "null");

  const currentValues = nonNullFocusValues("mCurrentFocus");
  const appValues = nonNullFocusValues("mFocusedApp");
  const focusedWindow = currentValues[0] ?? null;
  const focusedApp = appValues[0] ?? null;
  const focusSource =
    focusMatches.length > 0
      ? [...currentValues.map((v) => `mCurrentFocus=${v}`), ...appValues.map((v) => `mFocusedApp=${v}`)].join(" ")
      : windowSection;
  const focused = parseFocusedWindow(focusSource);

  const focusedWinToken = focusedWindow ? /Window\{([0-9a-fA-F]+)\b/.exec(focusedWindow)?.[1] ?? null : null;
  const windowBlockMatches = [...windowSection.matchAll(/^[^\S\r\n]*Window #\d+\b[^\r\n]*/gm)];
  let isSecureWindow = false;
  if (windowBlockMatches.length > 0) {
    for (let i = 0; i < windowBlockMatches.length; i++) {
      const start = windowBlockMatches[i]!.index ?? 0;
      const end = windowBlockMatches[i + 1]?.index ?? windowSection.length;
      const block = windowSection.slice(start, end);
      const matchesTarget =
        (focusedWinToken !== null && block.includes(`Window{${focusedWinToken}`)) ||
        (focusedWinToken === null && focused !== null && block.includes(focused.component));
      if (matchesTarget && hasSecureFlag(block)) {
        isSecureWindow = true;
        break;
      }
    }
  } else {
    isSecureWindow = hasSecureFlag(windowSection);
  }

  let imeShown = false;
  for (const match of imeSection.matchAll(/\bmInputShown\s*=\s*(true|false)\b/gi)) {
    if (match[1]!.toLowerCase() === "true") imeShown = true;
  }

  return {
    packageName: focused?.packageName ?? null,
    activity: focused?.activity ?? null,
    component: focused?.component ?? null,
    focusedWindow,
    focusedApp,
    isKeyguardShowing: detectKeyguard(windowSection, focusedWindow),
    isSecureWindow,
    imeShown,
  };
}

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
    "Prefer install_app, open_app, open_url, list_installed_apps, get_foreground_app, get_clipboard, and adb_shell_info for deterministic Android setup and inspection before falling back to UI taps.",
  splitterHints: [
    "When a task specifies a URL or deep link to open, prefer open_url",
    "When a task asks to launch an app by package name, prefer open_app",
    "When checking installed apps or resolving a package name, use list_installed_apps",
    "When verifying the active package, activity, lockscreen, FLAG_SECURE, or soft keyboard state, use get_foreground_app",
    "When reading synced clipboard text during an active session, use get_clipboard",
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
      name: "get_foreground_app",
      description:
        "Return active foreground package, activity, keyguard state, FLAG_SECURE status, and IME visibility in a single adb shell call",
      params: toJsonSchema(GetForegroundAppArgsSchema),
      timeoutMs: 5_000,
      readOnly: true,
      idempotent: true,
      writeAction: false,
      diagnosticRole: "foreground_app",
    },
    {
      name: "get_clipboard",
      description: "Read the latest scrcpy-synced Android clipboard text (capped at 64 KiB)",
      params: toJsonSchema(GetClipboardArgsSchema),
      timeoutMs: 5_000,
      readOnly: true,
      idempotent: true,
      writeAction: false,
    },
    {
      name: "adb_shell_info",
      description:
        "Return Android model, release, SDK level, ABI, screen size, density, foreground activity, keyguard, FLAG_SECURE, and IME state",
      params: toJsonSchema(AdbShellInfoArgsSchema),
      timeoutMs: 10_000,
      readOnly: true,
      idempotent: true,
      writeAction: false,
      diagnosticRole: "device_info",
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
  getClipboard?: () => DeviceClipboardSnapshot | null;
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
      if (isBlockedLoopbackOpenUrl(parsed.data.url).blocked) {
        return {
          ok: false,
          summary: "Blocked loopback URL in open_url",
          data: { url: parsed.data.url },
          error: "LOOPBACK_URL_BLOCKED: Refusing to open device loopback/control-plane URL via open_url",
          hint: "Device loopback HTTP/control-plane URLs cannot be opened via open_url; interact through the visible app UI instead.",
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

    case "get_foreground_app": {
      const res = await opts.adb.execDevice(opts.serial, ["shell", FOREGROUND_DUMP_CMD], {
        timeoutMs: 4_500,
        signal: opts.signal,
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          summary: "Failed to query get_foreground_app",
          data: {},
          error: res.stderr.trim() || `get_foreground_app exited ${res.exitCode}`,
          fatal: false,
        };
      }
      const snapshot = parseForegroundAndImeSnapshot(res.stdout);
      return {
        ok: true,
        summary: snapshot.component ?? (snapshot.isKeyguardShowing ? "keyguard" : "unknown"),
        data: { ...snapshot },
        error: null,
        fatal: false,
      };
    }

    case "get_clipboard": {
      const clip = opts.getClipboard?.() ?? null;
      if (!clip) {
        return {
          ok: false,
          summary: "Clipboard unavailable",
          data: {},
          errorCode: OSP_TOOL_ERROR_CODES.CAPABILITY_UNSUPPORTED,
          error: "No synced clipboard content is available for this device or session.",
          hint: CLIPBOARD_UNAVAILABLE_HINT,
          fatal: false,
        };
      }
      return {
        ok: true,
        summary: clip.truncated
          ? `Read clipboard (${clip.byteLength} bytes, truncated)`
          : `Read clipboard (${clip.byteLength} bytes)`,
        data: { ...clip },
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
        FOREGROUND_DUMP_CMD,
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
      const markerIdx = [
        res.stdout.indexOf(FOREGROUND_SNAPSHOT_MARKERS.window),
        res.stdout.indexOf(FOREGROUND_SNAPSHOT_MARKERS.ime),
      ]
        .filter((i) => i >= 0)
        .reduce((min, i) => Math.min(min, i), Number.POSITIVE_INFINITY);
      const headerText = Number.isFinite(markerIdx) ? res.stdout.slice(0, markerIdx) : res.stdout;
      const fields: Record<string, string> = {};
      for (const line of headerText.split(/\r?\n/)) {
        const eq = line.indexOf("=");
        if (eq > 0) fields[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
      }
      const { focus: rawFocus, ...restFields } = fields;
      const snapshot = parseForegroundAndImeSnapshot(
        Number.isFinite(markerIdx) ? res.stdout.slice(markerIdx) : rawFocus ?? "",
      );
      return {
        ok: true,
        summary: `${fields.model || "Android"} (Android ${fields.release || "?"}, SDK ${fields.sdk || "?"})${snapshot.component ? ` · ${snapshot.component}` : ""}`,
        data: {
          ...restFields,
          focus: snapshot.component,
          focusedWindow: restFields.focusedwindow ?? snapshot.focusedWindow,
          focusedApp: restFields.focusedapp ?? snapshot.focusedApp,
          packageName: snapshot.packageName,
          activity: snapshot.activity,
          isKeyguardShowing: snapshot.isKeyguardShowing,
          isSecureWindow: snapshot.isSecureWindow,
          imeShown: snapshot.imeShown,
        },
        error: null,
        fatal: false,
      };
    }

    default:
      throw new OspPluginError({ status: 404, errorCode: "TOOL_NOT_FOUND", message: `Unknown tool: ${opts.toolName}` });
  }
}
