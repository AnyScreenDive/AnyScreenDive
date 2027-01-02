import fsSync, { constants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { resolveRepoRoot } from "../../config/paths.ts";
import {
  detectChromeBinaries,
  discoverPlaywrightChromePaths,
  resolveAdbEnvCandidates,
} from "../../config/runtimes.ts";
import { SettingsStore } from "../../config/settings.ts";
import { stripUrlUserinfo } from "../../shared/utils.ts";
import { resolveSkydiveDir, resolveSkydivePython } from "../../skydive/runner.ts";
import { findChromeOrEdgeBinary } from "../chrome-app.ts";
import { checkMissingSharedLibs } from "./browser.ts";
import { CliExitError, EXIT_ERROR, emitResult, type CliContext } from "../cli-io.ts";

export interface DoctorCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly hint?: string;
}

export interface BinaryProbeResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly firstLine: string | null;
  readonly errorSummary: string | null;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly notFound: boolean;
}

function summarizeProbeError(stderr: string, stdout: string, shortMessage?: string): string | null {
  for (const raw of [stderr, stdout, shortMessage ?? ""]) {
    const line = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .at(-1);
    if (line) {
      const compact = line.replace(/\s+/g, " ");
      return compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
    }
  }
  return null;
}

export async function probeBinary(
  cmd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = 3_000,
): Promise<BinaryProbeResult> {
  const res = await execa(cmd, args, {
    reject: false,
    timeout: timeoutMs,
    windowsHide: true,
    ...(env ? { env } : {}),
  }).catch((err: unknown) => {
    const e = err as { code?: string; timedOut?: boolean; message?: string };
    return {
      exitCode: undefined,
      stdout: "",
      stderr: "",
      code: e?.code,
      timedOut: Boolean(e?.timedOut),
      shortMessage: e?.message ?? "",
    };
  });
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  const exitCode = typeof res.exitCode === "number" ? res.exitCode : null;
  const timedOut = Boolean((res as { timedOut?: boolean }).timedOut);
  const notFound = (res as { code?: string }).code === "ENOENT";
  const ok = !timedOut && !notFound && exitCode === 0;
  const firstLine = stdout.trim().split(/\r?\n/, 1)[0] || stderr.trim().split(/\r?\n/, 1)[0] || null;
  const errorSummary = ok
    ? null
    : summarizeProbeError(stderr, stdout, (res as { shortMessage?: string }).shortMessage);
  return { ok, stdout, stderr, firstLine, errorSummary, exitCode, timedOut, notFound };
}

export function formatPythonImportHint(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return 'Create a venv and install Skydive: python -m venv skydive\\.venv && skydive\\.venv\\Scripts\\pip install --no-deps -e skydive/upstream && skydive\\.venv\\Scripts\\pip install -e "skydive[dev]"';
  }
  return 'Create a venv and install Skydive: python3 -m venv skydive/.venv && skydive/.venv/bin/pip install --no-deps -e skydive/upstream && skydive/.venv/bin/pip install -e "skydive[dev]"';
}

const STANDARD_LLM_ENV_PROVIDERS: ReadonlyArray<{
  readonly keyEnv: string;
  readonly provider: string;
  readonly baseUrlEnv?: string;
  readonly modelEnv?: string;
  readonly defaultBaseUrl?: string;
}> = [
  { keyEnv: "ANYSCREENDIVE_LLM_API_KEY", provider: "openai-compatible", baseUrlEnv: "ANYSCREENDIVE_LLM_BASE_URL", modelEnv: "ANYSCREENDIVE_LLM_MODEL" },
  { keyEnv: "ANYSCREENDIVE_API_KEY", provider: "openai-compatible", baseUrlEnv: "ANYSCREENDIVE_LLM_BASE_URL", modelEnv: "ANYSCREENDIVE_LLM_MODEL" },
  { keyEnv: "OPENAI_API_KEY", provider: "openai-compatible", baseUrlEnv: "OPENAI_BASE_URL", modelEnv: "OPENAI_MODEL", defaultBaseUrl: "https://api.openai.com/v1" },
  { keyEnv: "ANTHROPIC_API_KEY", provider: "anthropic", baseUrlEnv: "ANTHROPIC_BASE_URL", modelEnv: "ANTHROPIC_MODEL", defaultBaseUrl: "https://api.anthropic.com" },
  { keyEnv: "DEEPSEEK_API_KEY", provider: "deepseek", baseUrlEnv: "DEEPSEEK_BASE_URL", modelEnv: "DEEPSEEK_MODEL", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { keyEnv: "GEMINI_API_KEY", provider: "openai-compatible", modelEnv: "GEMINI_MODEL" },
  { keyEnv: "GOOGLE_API_KEY", provider: "openai-compatible", modelEnv: "GEMINI_MODEL" },
];

export function resolveDoctorLlmStatus(
  settings: Awaited<ReturnType<SettingsStore["load"]>> | null,
  env: NodeJS.ProcessEnv,
): { readonly ok: boolean; readonly detail: string; readonly safeBaseUrl: string; readonly provider: string; readonly model: string } {
  const def = settings?.llm.default;
  const provider = def?.provider ?? "openai-compatible";
  const model = def?.model?.trim() ?? "";
  const safeBaseUrl = def?.baseUrl?.trim() ? stripUrlUserinfo(def.baseUrl.trim()) : "";
  const hasKeyEnv = Boolean(def?.apiKeyEnv && env[def.apiKeyEnv]?.trim());
  const hasInlineKey = Boolean(def?.apiKey?.trim());
  if (safeBaseUrl && model && (hasInlineKey || hasKeyEnv || provider === "ollama")) {
    return { ok: true, detail: `${provider} (${model}, ${safeBaseUrl})`, safeBaseUrl, provider, model };
  }
  for (const spec of STANDARD_LLM_ENV_PROVIDERS) {
    if (!env[spec.keyEnv]?.trim()) continue;
    const envBase = (spec.baseUrlEnv ? env[spec.baseUrlEnv]?.trim() : "") || safeBaseUrl || spec.defaultBaseUrl || "";
    const envModel = (spec.modelEnv ? env[spec.modelEnv]?.trim() : "") || model;
    const safeEnvBase = envBase ? stripUrlUserinfo(envBase) : "";
    const extras = [envModel ? `model=${envModel}` : "", safeEnvBase].filter(Boolean).join(", ");
    return {
      ok: true,
      detail: `${spec.provider} (env: ${spec.keyEnv}${extras ? `, ${extras}` : ""})`,
      safeBaseUrl: safeEnvBase,
      provider: spec.provider,
      model: envModel,
    };
  }
  if (env.OLLAMA_HOST?.trim()) {
    const safeHost = stripUrlUserinfo(env.OLLAMA_HOST.trim());
    return { ok: true, detail: `ollama (env: OLLAMA_HOST, ${safeHost})`, safeBaseUrl: safeHost, provider: "ollama", model };
  }
  return {
    ok: false,
    detail: safeBaseUrl
      ? `baseUrl=${safeBaseUrl}, missing API key (${def?.apiKeyEnv ?? "Settings"})`
      : "not configured",
    safeBaseUrl,
    provider,
    model,
  };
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

async function inspectAdbDeviceStates(
  adbBin: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ states: string[]; hints: string[] }> {
  const res = await execa(adbBin, ["devices"], {
    reject: false,
    timeout: 3_000,
    windowsHide: true,
    ...(env ? { env } : {}),
  }).catch(() => null);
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

async function resolveFastChromeBinary(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const isWin = platform === "win32";
  const accessMode = isWin ? constants.R_OK : constants.X_OK;
  const directCandidates: string[] = [];
  for (const key of ["ANYSCREENDIVE_BROWSER_BIN", "CHROME_PATH"] as const) {
    const val = env[key]?.trim();
    if (val) directCandidates.push(val);
  }
  if (platform === "darwin") {
    directCandidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (isWin) {
    directCandidates.push(
      path.win32.join(env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
      path.win32.join(env.LOCALAPPDATA ?? os.homedir(), "Google\\Chrome\\Application\\chrome.exe"),
      path.win32.join(env["PROGRAMFILES(X86)"] ?? env.PROGRAMFILES ?? "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
    );
  } else {
    const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
    for (const dir of pathDirs) {
      for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"]) {
        directCandidates.push(path.posix.join(dir, bin));
      }
    }
    directCandidates.push("/snap/bin/chromium");
  }
  for (const cand of directCandidates) {
    if (await access(cand, accessMode).then(() => true, () => false)) return cand;
  }
  const playwrightBins = await discoverPlaywrightChromePaths(platform, os.homedir(), env);
  if (playwrightBins[0]) return playwrightBins[0];
  const fallback = findChromeOrEdgeBinary({ platform, env }) ?? (await detectChromeBinaries(platform, os.homedir(), env))[0];
  return fallback ?? null;
}

async function resolveFastScrcpyServer(env: NodeJS.ProcessEnv, dataDir?: string): Promise<string | null> {
  const candidates: string[] = [];
  if (env.SCRCPY_SERVER_PATH?.trim()) candidates.push(env.SCRCPY_SERVER_PATH.trim());
  if (dataDir?.trim()) {
    const pluginsRoot = path.join(dataDir, "plugins");
    const pluginDirs = await readdir(pluginsRoot, { withFileTypes: true }).catch(() => []);
    const jars: string[] = [];
    await Promise.all(
      pluginDirs
        .filter((d) => d.isDirectory())
        .map(async (d) => {
          const files = await readdir(path.join(pluginsRoot, d.name)).catch(() => [] as string[]);
          for (const name of files) {
            if (/^scrcpy-server-v.*\.jar$/i.test(name)) jars.push(path.join(pluginsRoot, d.name, name));
          }
        }),
    );
    jars.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
    candidates.push(...jars);
  }
  candidates.push(
    "/usr/share/scrcpy/scrcpy-server",
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
  );
  for (const cand of candidates) {
    if (await access(cand, constants.R_OK).then(() => true, () => false)) return cand;
  }
  return null;
}

export async function runDoctorCommand(args: string[], ctx: CliContext): Promise<void> {
  const parsed = parseArgs({
    args,
    strict: true,
    options: { json: { type: "boolean", default: false } },
  });
  const asJson = Boolean(parsed.values.json);
  const nodeMajor = Number.parseInt(process.versions.node.split(".", 1)[0] ?? "0", 10);
  const nodeCheck: DoctorCheck = {
    id: "node",
    ok: nodeMajor >= 24,
    detail: `v${process.versions.node}`,
    ...(nodeMajor < 24 ? { hint: "Install Node.js >= 24.0.0" } : {}),
  };

  const repoRoot = resolveRepoRoot(import.meta.url);
  const skydiveDir = resolveSkydiveDir({ repoRoot, baseEnv: ctx.env });

  // Spawn all independent external probes BEFORE detectRuntimes() (which runs chrome-launcher synchronously)
  // so OS child processes execute concurrently with runtime discovery instead of forming a waterfall.
  const corePromise = ctx.daemon.discoverRunningCore();
  const settingsPromise = new SettingsStore(path.join(ctx.configDir, "settings.json")).load().catch(() => null);
  const tlsPromise = access(path.join(ctx.configDir, "tls"))
    .then(() => import("../../server/tls.ts").then(({ inspectTlsMaterial }) => inspectTlsMaterial(ctx.configDir)))
    .catch(() => null);

  const pyBin = await resolveSkydivePython(undefined, repoRoot, ctx.platform, ctx.env, skydiveDir);
  const pyEnv: NodeJS.ProcessEnv = { ...ctx.env };
  if (skydiveDir) {
    const upstreamSrc = path.join(skydiveDir, "upstream", "src");
    pyEnv.PYTHONPATH = [skydiveDir, upstreamSrc, ...(ctx.env.PYTHONPATH ? [ctx.env.PYTHONPATH] : [])].join(path.delimiter);
  }
  const pyVerPromise = probeBinary(pyBin, ["--version"], ctx.env);
  const pyVenvPromise = access(path.join(repoRoot, "skydive", ".venv")).then(() => true, () => false);
  const pyImportPromise = probeBinary(pyBin, ["-c", "import skydive_agent, skydive_ext; print('ok')"], pyEnv);

  const pythonPromise = Promise.all([pyVerPromise, pyVenvPromise, pyImportPromise]).then(
    ([verRes, venvExists, importRes]): DoctorCheck => {
      const pyVer = verRes.ok ? (verRes.firstLine ?? "ok") : null;
      const parsedPy = parsePythonVersion(pyVer);
      const pyVerOk = Boolean(parsedPy && (parsedPy.major > 3 || (parsedPy.major === 3 && parsedPy.minor >= 12)));
      const pyImportOk = pyVerOk && importRes.ok && importRes.firstLine === "ok";
      const pyOk = pyVerOk && pyImportOk;
      const importStatus = pyImportOk
        ? "ok"
        : importRes.timedOut
          ? "timeout (>3s)"
          : importRes.errorSummary
            ? `missing (${importRes.errorSummary})`
            : "missing";
      const detail = pyVer
        ? `${pyVer} (${pyBin}${venvExists ? ", .venv" : ""}, imports=${importStatus})`
        : verRes.timedOut
          ? `timed out (${pyBin})`
          : `not found (${pyBin})`;
      return {
        id: "python",
        ok: pyOk,
        detail,
        ...(!pyVerOk
          ? { hint: "Install Python >= 3.12 or set ANYSCREENDIVE_PYTHON_BIN" }
          : !pyImportOk
            ? {
                hint: importRes.timedOut
                  ? `Python import timed out; verify interpreter health or recreate venv: ${formatPythonImportHint(ctx.platform)}`
                  : formatPythonImportHint(ctx.platform),
              }
            : {}),
      };
    },
  );

  const zhFontsPromise: Promise<DoctorCheck | null> =
    ctx.platform === "linux"
      ? probeBinary("fc-list", [":lang=zh"], ctx.env).then((fcRes): DoctorCheck => {
          if (fcRes.notFound) {
            return {
              id: "zh-fonts",
              ok: false,
              detail: "fc-list unavailable (install fontconfig to inspect CJK fonts)",
              hint: "Install fontconfig and Chinese fonts (e.g. sudo apt install fontconfig fonts-noto-cjk)",
            };
          }
          if (fcRes.timedOut) {
            return {
              id: "zh-fonts",
              ok: false,
              detail: "fc-list timed out (>3s)",
              hint: "Verify fontconfig cache (fc-cache -f) and Chinese fonts (e.g. fonts-noto-cjk)",
            };
          }
          const installed = fcRes.ok && Boolean(fcRes.stdout.trim());
          return {
            id: "zh-fonts",
            ok: installed,
            detail: installed ? "installed" : "not found (CJK text may render as boxes)",
            ...(!installed ? { hint: "Install Chinese fonts (e.g. fonts-noto-cjk)" } : {}),
          };
        })
      : Promise.resolve(null);

  // Fan out ALL independent probes simultaneously (Chrome/ldd, ADB/devices, ffmpeg/encoders,
  // Python version/imports, fc-list, scrcpy-server, TLS, Core health, and LLM settings) so
  // cold-start doctor wall time approaches max(single probe) instead of sum(probes).
  const adbPromise = (async (): Promise<DoctorCheck> => {
    const candidates = await resolveAdbCandidates(ctx.platform, ctx.env, null);
    const probed = await Promise.all(
      candidates.map((candidate) =>
        probeBinary(candidate, ["version"], ctx.env).then((res) => ({ candidate, res })),
      ),
    );
    const match = probed.find((item) => item.res.ok);
    const adbFound = match?.candidate ?? null;
    const adbVer = match?.res.firstLine ?? null;
    const adbProbe = adbFound ? await inspectAdbDeviceStates(adbFound, ctx.env) : { states: [], hints: [] };
    const adbDetail = adbVer
      ? `${adbVer} (${adbFound}${adbProbe.states.length > 0 ? `, devices=${adbProbe.states.join("/")}` : ""})`
      : "not found (optional unless controlling Android)";
    return {
      id: "adb",
      ok: Boolean(adbVer) && adbProbe.states.length === 0,
      detail: adbDetail,
      ...(adbProbe.hints.length > 0 ? { hint: adbProbe.hints.join("; ") } : {}),
    };
  })();

  const ffmpegPromise = (async (): Promise<DoctorCheck> => {
    const ffmpegBin = ctx.env.FFMPEG_BIN?.trim() || "ffmpeg";
    const [verRes, encRes] = await Promise.all([
      probeBinary(ffmpegBin, ["-version"], ctx.env),
      execa(ffmpegBin, ["-encoders"], { reject: false, timeout: 3_000, windowsHide: true, env: ctx.env }).catch(() => null),
    ]);
    const ffmpegVer = verRes.ok ? (verRes.firstLine ?? "ok") : null;
    let h264Encoders: string[] = [];
    if (ffmpegVer && encRes && encRes.exitCode === 0) {
      const found = new Set<string>();
      for (const match of encRes.stdout.matchAll(/^\s*V[A-Z.]{5}\s+(libx264|libopenh264|h264_[a-z0-9_]+)\b/gm)) {
        if (match[1]) found.add(match[1]);
      }
      h264Encoders = [...found];
    }
    const hasH264 = h264Encoders.length > 0;
    return {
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
    };
  })();

  const chromeBundlePromise = resolveFastChromeBinary(ctx.platform, ctx.env).then(async (chromeBin) => {
    const sandboxStatus = detectLinuxChromeSandboxStatus(ctx.platform, ctx.env);
    const chromeCheck: DoctorCheck = {
      id: "chrome",
      ok: Boolean(chromeBin),
      detail: chromeBin
        ? `${chromeBin}${sandboxStatus ? ` (${sandboxStatus})` : ""}`
        : `not found${sandboxStatus ? ` (${sandboxStatus})` : ""}`,
      ...(!chromeBin
        ? { hint: "Run: anyscreendive browser install (or set ANYSCREENDIVE_BROWSER_BIN)" }
        : {}),
    };
    const chromeLibsCheck: DoctorCheck | null =
      ctx.platform === "linux" && chromeBin
        ? await checkMissingSharedLibs(chromeBin).then((missingLibs): DoctorCheck => ({
            id: "chrome-libs",
            ok: missingLibs.length === 0,
            detail: missingLibs.length === 0 ? "ok" : `missing: ${missingLibs.join(", ")}`,
            ...(missingLibs.length > 0 ? { hint: "sudo npx playwright install-deps chromium" } : {}),
          }))
        : null;
    return { chromeCheck, chromeLibsCheck };
  });

  const scrcpyPromise = resolveFastScrcpyServer(ctx.env, ctx.dataDir).then((scrcpyServerPath): DoctorCheck => ({
    id: "scrcpy-server",
    ok: Boolean(scrcpyServerPath),
    detail: scrcpyServerPath ?? "not cached yet (optional unless controlling Android)",
    ...(!scrcpyServerPath
      ? { hint: "Auto-downloaded on first Android stream, or set SCRCPY_SERVER_PATH / run 'npx @yume-chan/fetch-scrcpy-server <ver>'" }
      : {}),
  }));

  const llmPromise = Promise.all([settingsPromise, corePromise]).then(async ([settings, discovered]): Promise<DoctorCheck> => {
    const local = resolveDoctorLlmStatus(settings, ctx.env);
    let daemonLlmOk = false;
    if (!local.ok && discovered) {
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
    const llmOk = local.ok || daemonLlmOk;
    return {
      id: "llm",
      ok: llmOk,
      detail: local.ok
        ? local.detail
        : daemonLlmOk
          ? `${local.provider} (${local.model || "default"}, ${local.safeBaseUrl || "configured"} via running Core daemon)`
          : local.detail,
      ...(!llmOk ? { hint: "Configure LLM baseUrl/model and API key in Settings or provider env vars (e.g. OPENAI_API_KEY, ANTHROPIC_API_KEY)" } : {}),
    };
  });

  const [discovered, pythonCheck, zhFontsCheck, chromeBundle, adbCheck, scrcpyCheck, ffmpegCheck, tlsInfo, llmCheck] = await Promise.all([
    corePromise,
    pythonPromise,
    zhFontsPromise,
    chromeBundlePromise,
    adbPromise,
    scrcpyPromise,
    ffmpegPromise,
    tlsPromise,
    llmPromise,
  ]);

  const coreCheck: DoctorCheck = {
    id: "core",
    ok: true,
    detail: discovered
      ? `running (pid=${discovered.endpoint.pid}, port=${discovered.endpoint.port}, v${discovered.health.coreVersion})`
      : "not running (will auto-start on demand)",
  };

  let tlsCheck: DoctorCheck;
  if (!tlsInfo) {
    tlsCheck = {
      id: "tls",
      ok: true,
      detail: "not generated yet (created automatically by 'serve --remote')",
    };
  } else {
    const days = tlsInfo.remainingDays;
    const tlsOk = days === null || days > 0;
    const sans = [...tlsInfo.sanDns, ...tlsInfo.sanIps].join(",") || "(none)";
    const fp = tlsInfo.caFingerprintSha256 ? `, caSha256=${tlsInfo.caFingerprintSha256}` : "";
    tlsCheck = {
      id: "tls",
      ok: tlsOk,
      detail: `tier=${tlsInfo.tier}, days=${days ?? "?"}, sans=${sans}${fp}`,
      ...(days !== null && days <= 14 ? { hint: "Certificate expiring soon; restart 'serve --remote' or renew ACME certificate" } : {}),
    };
  }

  const checks: DoctorCheck[] = [
    nodeCheck,
    coreCheck,
    pythonCheck,
    chromeBundle.chromeCheck,
    ...(chromeBundle.chromeLibsCheck ? [chromeBundle.chromeLibsCheck] : []),
    ...(zhFontsCheck ? [zhFontsCheck] : []),
    adbCheck,
    scrcpyCheck,
    ffmpegCheck,
    tlsCheck,
    llmCheck,
  ];

  const ok = checks.filter((c) => c.id === "node" || c.id === "python").every((c) => c.ok);
  emitResult(ctx, asJson, { ok, checks }, () =>
    checks.map((c) => `[${c.ok ? "ok" : "warn"}] ${c.id}: ${c.detail}${c.hint ? ` — ${c.hint}` : ""}`),
  );
  if (!ok) {
    throw new CliExitError(EXIT_ERROR, "");
  }
}
