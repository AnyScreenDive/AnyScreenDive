import { access } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { resolveRepoRoot } from "../../config/paths.ts";
import { SettingsStore } from "../../config/settings.ts";
import { resolveSkydivePython } from "../../skydive/runner.ts";
import { findChromeOrEdgeBinary } from "../chrome-app.ts";
import { emitResult, type CliContext } from "../cli-io.ts";

interface DoctorCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly hint?: string;
}

async function probeBinary(cmd: string, args: string[]): Promise<string | null> {
  const res = await execa(cmd, args, { reject: false, timeout: 3_000, windowsHide: true }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout.trim().split(/\r?\n/, 1)[0] || res.stderr.trim().split(/\r?\n/, 1)[0] || "ok";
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
  const pyBin = await resolveSkydivePython(undefined, repoRoot, ctx.platform, ctx.env);
  const pyVer = await probeBinary(pyBin, ["--version"]);
  const venvExists = await access(path.join(repoRoot, "skydive", ".venv")).then(() => true, () => false);
  checks.push({
    id: "python",
    ok: Boolean(pyVer),
    detail: pyVer ? `${pyVer} (${pyBin}${venvExists ? ", .venv" : ""})` : `not found (${pyBin})`,
    ...(!pyVer ? { hint: "Install Python 3.11+ or set ANYSCREENDIVE_PYTHON_BIN" } : {}),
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
    ...(!chromeBin ? { hint: "Install Chrome/Chromium or set ANYSCREENDIVE_BROWSER_BIN" } : {}),
  });

  const adbVer = await probeBinary(ctx.env.ADB_PATH?.trim() || "adb", ["version"]);
  checks.push({
    id: "adb",
    ok: Boolean(adbVer),
    detail: adbVer ?? "not found (optional unless controlling Android)",
  });

  const settings = await new SettingsStore(path.join(ctx.configDir, "settings.json")).load().catch(() => null);
  const def = settings?.llm.default;
  const hasKeyEnv = Boolean(def?.apiKeyEnv && ctx.env[def.apiKeyEnv]?.trim());
  const hasInlineKey = Boolean(def?.apiKey?.trim());
  const hasBaseUrl = Boolean(def?.baseUrl?.trim());
  const llmOk = Boolean(hasBaseUrl && (hasInlineKey || hasKeyEnv || def?.provider === "ollama"));
  checks.push({
    id: "llm",
    ok: llmOk,
    detail: llmOk
      ? `${def?.provider ?? "openai-compatible"} (${def?.model ?? "default"}, ${def?.baseUrl})`
      : hasBaseUrl
        ? `baseUrl=${def?.baseUrl}, missing API key (${def?.apiKeyEnv ?? "Settings"})`
        : "not configured",
    ...(!llmOk ? { hint: "Configure LLM baseUrl/model and API key in Settings or env" } : {}),
  });

  const ok = checks.filter((c) => c.id !== "adb").every((c) => c.ok);
  emitResult(ctx, asJson, { ok, checks }, () =>
    checks.map((c) => `[${c.ok ? "ok" : "warn"}] ${c.id}: ${c.detail}${c.hint ? ` — ${c.hint}` : ""}`),
  );
}
