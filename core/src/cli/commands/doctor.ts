import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { resolveRepoRoot } from "../../config/paths.ts";
import { SettingsStore } from "../../config/settings.ts";
import { stripUrlUserinfo } from "../../shared/utils.ts";
import { resolveSkydiveDir, resolveSkydivePython } from "../../skydive/runner.ts";
import { findChromeOrEdgeBinary } from "../chrome-app.ts";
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

async function resolveAdbCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<string[]> {
  const out = new Set<string>();
  const explicit = env.ADB_PATH?.trim() || env.ANYSCREENDIVE_ADB_PATH?.trim();
  if (explicit) out.add(explicit);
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
        ? { hint: 'Install Skydive packages: pip install -e skydive/upstream -e "skydive[dev]"' }
        : {}),
  });

  const ffmpegVer = await probeBinary("ffmpeg", ["-version"]);
  checks.push({
    id: "ffmpeg",
    ok: Boolean(ffmpegVer),
    detail: ffmpegVer ?? "not found",
    ...(!ffmpegVer ? { hint: "Install ffmpeg for --save-video MP4 recording" } : {}),
  });

  const chromeBin = findChromeOrEdgeBinary({ platform: ctx.platform, env: ctx.env });
  checks.push({
    id: "chrome",
    ok: Boolean(chromeBin),
    detail: chromeBin ?? "not found",
    ...(!chromeBin ? { hint: "Install Chrome/Chromium/Edge or set ANYSCREENDIVE_BROWSER_BIN" } : {}),
  });

  let adbVer: string | null = null;
  let adbFound: string | null = null;
  for (const candidate of await resolveAdbCandidates(ctx.platform, ctx.env)) {
    const out = await probeBinary(candidate, ["version"]);
    if (out) {
      adbVer = out;
      adbFound = candidate;
      break;
    }
  }
  checks.push({
    id: "adb",
    ok: Boolean(adbVer),
    detail: adbVer ? `${adbVer} (${adbFound})` : "not found (optional unless controlling Android)",
  });

  const settings = await new SettingsStore(path.join(ctx.configDir, "settings.json")).load().catch(() => null);
  const def = settings?.llm.default;
  const hasKeyEnv = Boolean(def?.apiKeyEnv && ctx.env[def.apiKeyEnv]?.trim());
  const hasInlineKey = Boolean(def?.apiKey?.trim());
  const safeBaseUrl = def?.baseUrl?.trim() ? stripUrlUserinfo(def.baseUrl.trim()) : "";
  const llmOk = Boolean(safeBaseUrl && (hasInlineKey || hasKeyEnv || def?.provider === "ollama"));
  checks.push({
    id: "llm",
    ok: llmOk,
    detail: llmOk
      ? `${def?.provider ?? "openai-compatible"} (${def?.model ?? "default"}, ${safeBaseUrl})`
      : safeBaseUrl
        ? `baseUrl=${safeBaseUrl}, missing API key (${def?.apiKeyEnv ?? "Settings"})`
        : "not configured",
    ...(!llmOk ? { hint: "Configure LLM baseUrl/model and API key in Settings or env" } : {}),
  });

  const ok = checks.filter((c) => c.id !== "adb").every((c) => c.ok);
  emitResult(ctx, asJson, { ok, checks }, () =>
    checks.map((c) => `[${c.ok ? "ok" : "warn"}] ${c.id}: ${c.detail}${c.hint ? ` — ${c.hint}` : ""}`),
  );
  if (!ok) {
    throw new CliExitError(EXIT_ERROR, "");
  }
}
