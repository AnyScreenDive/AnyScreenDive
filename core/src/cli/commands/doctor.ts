import fsSync from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { resolveRepoRoot } from "../../config/paths.ts";
import { detectRuntimes, resolveAdbEnvCandidates } from "../../config/runtimes.ts";
import { SettingsStore } from "../../config/settings.ts";
import { stripUrlUserinfo } from "../../shared/utils.ts";
import { resolveSkydiveDir, resolveSkydivePython } from "../../skydive/runner.ts";
import { findChromeOrEdgeBinary } from "../chrome-app.ts";
import { checkMissingSharedLibs } from "./browser.ts";
import { CliExitError, EXIT_ERROR, emitResult, type CliContext } from "../cli-io.ts";

interface DoctorCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly hint?: string;
}

async function probeBinary(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  const res = await execa(cmd, args, { reject: false, timeout: 3_000, windowsHide: true, ...(env ? { env } : {}) }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout.trim().split(/\r?\n/, 1)[0] || res.stderr.trim().split(/\r?\n/, 1)[0] || "ok";
}

function parsePythonVersion(raw: string | null): { major: number; minor: number } | null {
  if (!raw) return null;
  const match = /Python\s+(\d+)\.(\d+)/i.exec(raw);
  if (!match) return null;
  return { major: Number.parseInt(match[1]!, 10), minor: Number.parseInt(match[2]!, 10) };
}

function readTrimmedSafe(filePath: string): string | null {
  try {
    return fsSync.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

function detectLinuxChromeSandboxStatus(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  if (platform !== "linux") return null;
  if (env.ANYSCREENDIVE_CHROME_FORCE_SANDBOX === "1") return "sandbox=forced-on";
  if (env.ANYSCREENDIVE_CHROME_NO_SANDBOX === "1") return "sandbox=forced-off (ANYSCREENDIVE_CHROME_NO_SANDBOX=1)";
  if (readTrimmedSafe("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1") {
    return "sandbox=auto-off (AppArmor restricts unprivileged userns)";
  }
  if (readTrimmedSafe("/proc/sys/kernel/unprivileged_userns_clone") === "0") {
    return "sandbox=auto-off (unprivileged_userns_clone=0)";
  }
  if (fsSync.existsSync("/.dockerenv")) return "sandbox=auto-off (container)";
  if (typeof process.geteuid === "function" && process.geteuid() === 0) return "sandbox=auto-off (root)";
  return "sandbox=on";
}

async function resolveAdbCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, detected: string | null): Promise<string[]> {
  const out = new Set<string>();
  for (const explicit of resolveAdbEnvCandidates(env)) out.add(explicit);
  if (detected) out.add(detected);
  out.add("adb");
  const sdkRoots = [
    env.ANDROID_HOME?.trim(),
    env.ANDROID_SDK_ROOT?.trim(),
    platform === "darwin"
      ? path.join(os.homedir(), "Library", "Android", "sdk")
      : platform === "win32"
        ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Android", "Sdk")
        : path.join(os.homedir(), "Android", "Sdk"),
  ].filter((d): d is string => Boolean(d));
  const binName = platform === "win32" ? "adb.exe" : "adb";
  for (const root of sdkRoots) {
    out.add(path.join(root, "platform-tools", binName));
  }
  return [...out];
}

async function inspectAdbDeviceStates(adbBin: string): Promise<{ states: string[]; hints: string[] }> {
  const res = await execa(adbBin, ["devices"], { reject: false, timeout: 3_000, windowsHide: true }).catch(() => null);
  if (!res || res.exitCode !== 0) return { states: [], hints: [] };
  const states: string[] = [];
  const hints: string[] = [];
  let sawNoPerm = false;
  let sawUnauth = false;
  let sawOffline = false;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    if (line.includes("no permissions")) {
      sawNoPerm = true;
      states.push("no permissions");
    } else if (/\bunauthorized\b/.test(line)) {
      sawUnauth = true;
      states.push("unauthorized");
    } else if (/\boffline\b/.test(line)) {
      sawOffline = true;
      states.push("offline");
    }
  }
  if (sawNoPerm) {
    hints.push("Add Android udev rules (/etc/udev/rules.d/51-android.rules), re-plug USB, and run 'adb kill-server && adb start-server'");
  }
  if (sawUnauth) {
    hints.push("Accept the USB debugging authorization prompt on the Android device");
  }
  if (sawOffline) {
    hints.push("Reconnect USB cable or run 'adb reconnect offline'");
  }
  return { states: [...new Set(states)], hints };
}

export async function runDoctorCommand(args: string[], ctx: CliContext): Promise<void> {
  const parsed = parseArgs({
    args,
    strict: true,
    options: { json: { type: "boolean", default: false } },
  });
  const asJson = Boolean(parsed.values.json);
  const checks: DoctorCheck[] = [];

  const nodeMajor = Number.parseInt(process.versions.node.split(".", 1)[0] ?? "0", 10);
  checks.push({
    id: "node",
    ok: nodeMajor >= 24,
    detail: `v${process.versions.node}`,
    ...(nodeMajor < 24 ? { hint: "Install Node.js >= 24.0.0" } : {}),
  });

  const discovered = await ctx.daemon.discoverRunningCore();
  checks.push({
    id: "core",
    ok: true,
    detail: discovered
      ? `running (pid=${discovered.endpoint.pid}, port=${discovered.endpoint.port}, v${discovered.health.coreVersion})`
      : "not running (will auto-start on demand)",
  });

  const repoRoot = resolveRepoRoot(import.meta.url);
  const runtimes = await detectRuntimes({ env: ctx.env, platform: ctx.platform, repoRoot, dataDir: ctx.dataDir });

  const skydiveDir = resolveSkydiveDir({ repoRoot, baseEnv: ctx.env });
  const pyBin = await resolveSkydivePython(undefined, repoRoot, ctx.platform, ctx.env, skydiveDir);
  const pyVer = await probeBinary(pyBin, ["--version"]);
  const parsedPy = parsePythonVersion(pyVer);
  const pyVerOk = Boolean(parsedPy && (parsedPy.major > 3 || (parsedPy.major === 3 && parsedPy.minor >= 12)));
  const venvExists = await access(path.join(repoRoot, "skydive", ".venv")).then(() => true, () => false);
  let pyImportOk = false;
  if (pyVerOk) {
    const pyEnv: NodeJS.ProcessEnv = { ...ctx.env };
    if (skydiveDir) {
      const upstreamSrc = path.join(skydiveDir, "upstream", "src");
      pyEnv.PYTHONPATH = [skydiveDir, upstreamSrc, ...(ctx.env.PYTHONPATH ? [ctx.env.PYTHONPATH] : [])].join(path.delimiter);
    }
    const importRes = await probeBinary(pyBin, ["-c", "import skydive_agent, skydive_ext; print('ok')"], pyEnv);
    pyImportOk = importRes === "ok";
  }
  const pyOk = pyVerOk && pyImportOk;
  checks.push({
    id: "python",
    ok: pyOk,
    detail: pyVer
      ? `${pyVer} (${pyBin}${venvExists ? ", .venv" : ""}, imports=${pyImportOk ? "ok" : "missing"})`
      : `not found (${pyBin})`,
    ...(!pyVerOk
      ? { hint: "Install Python >= 3.12 or set ANYSCREENDIVE_PYTHON_BIN" }
      : !pyImportOk
        ? { hint: 'Install Skydive packages: pip install --no-deps -e skydive/upstream && pip install -e "skydive[dev]"' }
        : {}),
  });

  const chromeBin = runtimes.chromePaths[0] ?? findChromeOrEdgeBinary({ platform: ctx.platform, env: ctx.env });
  const sandboxStatus = detectLinuxChromeSandboxStatus(ctx.platform, ctx.env);
  checks.push({
    id: "chrome",
    ok: Boolean(chromeBin),
    detail: chromeBin
      ? `${chromeBin}${sandboxStatus ? ` (${sandboxStatus})` : ""}`
      : `not found${sandboxStatus ? ` (${sandboxStatus})` : ""}`,
    ...(!chromeBin
      ? { hint: "Run: anyscreendive browser install (or set ANYSCREENDIVE_BROWSER_BIN)" }
      : {}),
  });

  if (ctx.platform === "linux") {
    if (chromeBin) {
      const missingLibs = await checkMissingSharedLibs(chromeBin);
      checks.push({
        id: "chrome-libs",
        ok: missingLibs.length === 0,
        detail: missingLibs.length === 0 ? "ok" : `missing: ${missingLibs.join(", ")}`,
        ...(missingLibs.length > 0 ? { hint: "sudo npx playwright install-deps chromium" } : {}),
      });
    }
    const zhFont = await probeBinary("fc-list", [":lang=zh"]);
    checks.push({
      id: "zh-fonts",
      ok: Boolean(zhFont),
      detail: zhFont ? "installed" : "not found (CJK text may render as boxes)",
      ...(!zhFont ? { hint: "Install Chinese fonts (e.g. fonts-noto-cjk)" } : {}),
    });
  }

  let adbVer: string | null = null;
  let adbFound: string | null = null;
  for (const candidate of await resolveAdbCandidates(ctx.platform, ctx.env, runtimes.adbPath)) {
    const out = await probeBinary(candidate, ["version"]);
    if (out) {
      adbVer = out;
      adbFound = candidate;
      break;
    }
  }
  const adbProbe = adbFound ? await inspectAdbDeviceStates(adbFound) : { states: [], hints: [] };
  const adbDetail = adbVer
    ? `${adbVer} (${adbFound}${adbProbe.states.length > 0 ? `, devices=${adbProbe.states.join("/")}` : ""})`
    : "not found (optional unless controlling Android)";
  checks.push({
    id: "adb",
    ok: Boolean(adbVer) && adbProbe.states.length === 0,
    detail: adbDetail,
    ...(adbProbe.hints.length > 0 ? { hint: adbProbe.hints.join("; ") } : {}),
  });

  checks.push({
    id: "scrcpy-server",
    ok: Boolean(runtimes.scrcpyServerPath),
    detail: runtimes.scrcpyServerPath ?? "not cached yet (optional unless controlling Android)",
    ...(!runtimes.scrcpyServerPath
      ? { hint: "Auto-downloaded on first Android stream, or set SCRCPY_SERVER_PATH / run 'npx @yume-chan/fetch-scrcpy-server <ver>'" }
      : {}),
  });

  const ffmpegBin = runtimes.ffmpegPath ?? "ffmpeg";
  const ffmpegVer = await probeBinary(ffmpegBin, ["-version"]);
  let h264Encoders: string[] = [];
  if (ffmpegVer) {
    const encRes = await execa(ffmpegBin, ["-encoders"], {
      reject: false,
      timeout: 3_000,
      windowsHide: true,
    }).catch(() => null);
    if (encRes && encRes.exitCode === 0) {
      const found = new Set<string>();
      for (const match of encRes.stdout.matchAll(/^\s*V[A-Z.]{5}\s+(libx264|libopenh264|h264_[a-z0-9_]+)\b/gm)) {
        if (match[1]) found.add(match[1]);
      }
      h264Encoders = [...found];
    }
  }
  const hasH264 = h264Encoders.length > 0;
  checks.push({
    id: "ffmpeg",
    ok: Boolean(ffmpegVer) && hasH264,
    detail: !ffmpegVer
      ? "not found"
      : hasH264
        ? `${ffmpegVer} (${ffmpegBin}, encoders=${h264Encoders.join(",")})`
        : `${ffmpegVer} (${ffmpegBin}, h264=missing)`,
    ...(!ffmpegVer
      ? { hint: "Install ffmpeg with libx264/h264 support (e.g. 'brew install ffmpeg' or 'sudo apt install ffmpeg') for --save-video MP4 recording" }
      : !hasH264
        ? { hint: "Reinstall ffmpeg with libx264 or h264 encoder support (e.g. 'sudo apt install ffmpeg' or 'brew install ffmpeg') for browser-playable MP4 recording" }
        : {}),
  });

  const { inspectTlsMaterial } = await import("../../server/tls.ts");
  const tlsInfo = await inspectTlsMaterial(ctx.configDir);
  if (!tlsInfo) {
    checks.push({
      id: "tls",
      ok: true,
      detail: "not generated yet (created automatically by 'serve --remote')",
    });
  } else {
    const days = tlsInfo.remainingDays;
    const tlsOk = days === null || days > 0;
    const sans = [...tlsInfo.sanDns, ...tlsInfo.sanIps].join(",") || "(none)";
    const fp = tlsInfo.caFingerprintSha256 ? `, caSha256=${tlsInfo.caFingerprintSha256}` : "";
    checks.push({
      id: "tls",
      ok: tlsOk,
      detail: `tier=${tlsInfo.tier}, days=${days ?? "?"}, sans=${sans}${fp}`,
      ...(days !== null && days <= 14 ? { hint: "Certificate expiring soon; restart 'serve --remote' or renew ACME certificate" } : {}),
    });
  }

  const settings = await new SettingsStore(path.join(ctx.configDir, "settings.json")).load().catch(() => null);
  const def = settings?.llm.default;
  const hasKeyEnv = Boolean(def?.apiKeyEnv && ctx.env[def.apiKeyEnv]?.trim());
  const hasInlineKey = Boolean(def?.apiKey?.trim());
  const safeBaseUrl = def?.baseUrl?.trim() ? stripUrlUserinfo(def.baseUrl.trim()) : "";
  const localLlmOk = Boolean(safeBaseUrl && def?.model?.trim() && (hasInlineKey || hasKeyEnv || def?.provider === "ollama"));
  let daemonLlmOk = false;
  if (!localLlmOk && discovered) {
    const llmHealth = await ctx.daemon
      .requestJson<{
        configured?: boolean;
        pi?: { configured?: boolean; status?: string };
        skydive?: { configured?: boolean; status?: string };
      }>("GET", "/api/v1/settings/llm-health", { autoLaunch: false, timeoutMs: 4_000 })
      .catch(() => null);
    daemonLlmOk = Boolean(
      llmHealth?.configured &&
        (llmHealth.pi?.status === "ok" || llmHealth.skydive?.status === "ok"),
    );
  }
  const llmOk = localLlmOk || daemonLlmOk;
  checks.push({
    id: "llm",
    ok: llmOk,
    detail: localLlmOk
      ? `${def?.provider ?? "openai-compatible"} (${def?.model ?? "default"}, ${safeBaseUrl})`
      : daemonLlmOk
        ? `${def?.provider ?? "openai-compatible"} (${def?.model ?? "default"}, ${safeBaseUrl || "configured"} via running Core daemon)`
        : safeBaseUrl
          ? `baseUrl=${safeBaseUrl}, missing API key (${def?.apiKeyEnv ?? "Settings"})`
          : "not configured",
    ...(!llmOk ? { hint: "Configure LLM baseUrl/model and API key in Settings or env" } : {}),
  });

  const ok = checks.filter((c) => c.id === "node" || c.id === "python").every((c) => c.ok);
  emitResult(ctx, asJson, { ok, checks }, () =>
    checks.map((c) => `[${c.ok ? "ok" : "warn"}] ${c.id}: ${c.detail}${c.hint ? ` — ${c.hint}` : ""}`),
  );
  if (!ok) {
    throw new CliExitError(EXIT_ERROR, "");
  }
}
