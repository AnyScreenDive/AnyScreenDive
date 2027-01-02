import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { execa } from "execa";
import { detectChromeBinaries } from "../../config/runtimes.ts";
import { CliExitError, EXIT_ERROR, EXIT_USAGE, emitResult, writeErr, writeOut, type CliContext } from "../cli-io.ts";

export const PLAYWRIGHT_MIRROR_CANDIDATES = [
  "https://cdn.playwright.dev",
  "https://playwright.azureedge.net",
  "https://npmmirror.com/mirrors/playwright",
] as const;

export const NPM_REGISTRY_CANDIDATES = [
  "https://registry.npmjs.org",
  "https://registry.npmmirror.com",
] as const;

const PROBE_TIMEOUT_MS = 4_500;
const EDGE_REACHABLE_SCORE_NUMERATOR = 1_000_000;

export interface MirrorProbeResult {
  readonly url: string;
  readonly ok: boolean;
  readonly status: number;
  readonly bytes: number;
  readonly elapsedMs: number;
  readonly bytesPerSec: number;
}

export interface MirrorSelection {
  readonly selected: string;
  readonly fromEnv: boolean;
  readonly probes: readonly MirrorProbeResult[];
  readonly usedFallback?: boolean;
}

export type MirrorProbeFn = (url: string) => Promise<MirrorProbeResult>;

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export function rankMirrorsByThroughput(results: readonly MirrorProbeResult[]): MirrorProbeResult[] {
  return results
    .filter((r) => r.ok && r.bytesPerSec > 0)
    .sort((a, b) => (b.bytesPerSec - a.bytesPerSec) || (a.elapsedMs - b.elapsedMs));
}

export async function resolveMirrorOverrideOrProbe(params: {
  readonly label: string;
  readonly envValue?: string | null;
  readonly envHint: string;
  readonly candidates: readonly string[];
  readonly probe: MirrorProbeFn;
  readonly fallbackOnProbeFailure?: boolean;
}): Promise<MirrorSelection> {
  const override = params.envValue?.trim();
  if (override) {
    return { selected: stripTrailingSlashes(override), fromEnv: true, probes: [] };
  }
  const probes = await Promise.all(params.candidates.map((cand) => params.probe(cand)));
  const ranked = rankMirrorsByThroughput(probes);
  if (!ranked[0]) {
    if (params.fallbackOnProbeFailure && params.candidates[0]) {
      return {
        selected: stripTrailingSlashes(params.candidates[0]),
        fromEnv: false,
        probes: [],
        usedFallback: true,
      };
    }
    throw new CliExitError(
      EXIT_ERROR,
      `No reachable ${params.label} mirror found (${params.candidates.join(", ")}). Check network/proxy or set ${params.envHint}.`,
    );
  }
  return { selected: stripTrailingSlashes(ranked[0].url), fromEnv: false, probes: ranked };
}

/**
 * Version- and OS-agnostic CDN edge reachability/latency probe.
 * Avoids hardcoding a historical Chromium build path that can rotate or fail on non-Linux hosts.
 * Object-store CDNs (e.g. Azure Front Door / Blob Storage) legitimately return 400/403/404 on `/`,
 * which proves full TLS+HTTP edge connectivity while measuring RTT cleanly.
 */
export async function probeMirrorReachability(
  baseUrl: string,
  opts: { readonly suffix?: string; readonly timeoutMs?: number } = {},
): Promise<MirrorProbeResult> {
  const target = `${stripTrailingSlashes(baseUrl)}${opts.suffix ?? "/"}`;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const start = performance.now();
  try {
    let res = await fetch(target, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 405 || res.status === 501) {
      await res.body?.cancel().catch(() => {});
      res = await fetch(target, {
        method: "GET",
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Range: "bytes=0-16383" },
      });
    }
    await res.body?.cancel().catch(() => {});
    const elapsedMs = Math.max(1, Math.round(performance.now() - start));
    const reachable = res.status >= 200 && res.status < 500 && res.status !== 407 && res.status !== 429;
    return {
      url: baseUrl,
      ok: reachable,
      status: res.status,
      bytes: 0,
      elapsedMs,
      bytesPerSec: reachable ? Math.round(EDGE_REACHABLE_SCORE_NUMERATOR / elapsedMs) : 0,
    };
  } catch {
    return { url: baseUrl, ok: false, status: 0, bytes: 0, elapsedMs: Math.round(performance.now() - start), bytesPerSec: 0 };
  }
}

async function probeMirrorUrl(baseUrl: string, suffix: string, rangeBytes?: number): Promise<MirrorProbeResult> {
  const target = `${stripTrailingSlashes(baseUrl)}${suffix}`;
  const start = performance.now();
  try {
    const res = await fetch(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: rangeBytes ? { Range: `bytes=0-${rangeBytes - 1}` } : undefined,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { url: baseUrl, ok: false, status: res.status, bytes: 0, elapsedMs: performance.now() - start, bytesPerSec: 0 };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const elapsedMs = Math.max(1, performance.now() - start);
    const bytes = buf.byteLength;
    return {
      url: baseUrl,
      ok: bytes > 0,
      status: res.status,
      bytes,
      elapsedMs: Math.round(elapsedMs),
      bytesPerSec: Math.round((bytes / elapsedMs) * 1000),
    };
  } catch {
    return { url: baseUrl, ok: false, status: 0, bytes: 0, elapsedMs: Math.round(performance.now() - start), bytesPerSec: 0 };
  }
}

async function runStreamingCommand(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  asJson: boolean,
  ctx: CliContext,
): Promise<number> {
  const outFn = asJson ? (line: string) => writeErr(ctx, line) : (line: string) => writeOut(ctx, line);
  const child = execa(cmd, args, {
    env,
    reject: false,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    buffer: false,
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    if (asJson) ctx.stderr(text);
    else ctx.stdout(text);
  });
  child.stderr?.on("data", (chunk: Buffer) => ctx.stderr(chunk.toString("utf8")));
  const res = await child;
  if (res.exitCode !== 0 && !res.stdout && !res.stderr && res.message) {
    outFn(res.message);
  }
  return res.exitCode ?? 1;
}

export function resolveSiblingNpxCommand(platform: NodeJS.Platform, execPath = process.execPath): {
  npxCmd: string;
  binDir: string | null;
} {
  const name = platform === "win32" ? "npx.cmd" : "npx";
  const dir = execPath ? path.dirname(execPath) : "";
  if (dir) {
    const candidate = path.join(dir, name);
    if (fsSync.existsSync(candidate)) {
      return { npxCmd: candidate, binDir: dir };
    }
  }
  return { npxCmd: name, binDir: null };
}

function buildExecEnv(baseEnv: NodeJS.ProcessEnv, binDir: string | null, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...extra };
  if (binDir) {
    const currentPath = merged.PATH ?? "";
    const parts = currentPath.split(path.delimiter).filter(Boolean);
    if (!parts.includes(binDir)) {
      merged.PATH = currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir;
    }
  }
  return merged;
}

async function canRunPasswordlessSudo(): Promise<boolean> {
  const res = await execa("sudo", ["-n", "true"], { reject: false, timeout: 3_000, windowsHide: true }).catch(() => null);
  return Boolean(res && res.exitCode === 0);
}

/** Parses `ldd` stdout lines into a sorted, deduplicated list of missing shared library names. */
export function parseMissingSharedLibs(lddOutput: string): string[] {
  const missing = new Set<string>();
  for (const rawLine of lddOutput.split(/\r?\n/)) {
    const match = /^\s*([^\s=>]+)\s*=>\s*not found\b/i.exec(rawLine);
    if (match?.[1]) missing.add(match[1]);
  }
  return [...missing].sort();
}

export async function checkMissingSharedLibs(browserPath: string): Promise<string[]> {
  const res = await execa("ldd", [browserPath], { reject: false, timeout: 5_000, windowsHide: true }).catch(() => null);
  if (!res || (!res.stdout && !res.stderr)) return [];
  return parseMissingSharedLibs(`${res.stdout}\n${res.stderr}`);
}

async function ensureLinuxSharedLibs(params: {
  browserPath: string;
  withDeps: boolean;
  npmRegistry: string;
  npxCmd: string;
  childEnv: NodeJS.ProcessEnv;
  asJson: boolean;
  ctx: CliContext;
  log: (msg: string) => void;
}): Promise<{ depsInstalled: boolean; missingSharedLibs: string[]; depsHint?: string }> {
  let missingSharedLibs = await checkMissingSharedLibs(params.browserPath);
  const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
  let depsInstalled = false;
  let depsHint: string | undefined;
  const shouldInstallDeps = missingSharedLibs.length > 0 || (params.withDeps && isRoot);
  if (shouldInstallDeps && (isRoot || await canRunPasswordlessSudo())) {
    if (missingSharedLibs.length > 0) {
      params.log(`Detected missing shared libraries for ${params.browserPath}: ${missingSharedLibs.join(", ")}. Installing system deps...`);
    }
    const depsArgs = ["--yes", `--registry=${params.npmRegistry}`, "playwright", "install-deps", "chromium"];
    const cmd = isRoot ? params.npxCmd : "sudo";
    const fullArgs = isRoot
      ? depsArgs
      : [
          "-n",
          "env",
          `PATH=${params.childEnv.PATH ?? "/usr/bin:/bin"}`,
          ...(params.childEnv.PLAYWRIGHT_DOWNLOAD_HOST ? [`PLAYWRIGHT_DOWNLOAD_HOST=${params.childEnv.PLAYWRIGHT_DOWNLOAD_HOST}`] : []),
          params.npxCmd,
          ...depsArgs,
        ];
    const depsCode = await runStreamingCommand(cmd, fullArgs, params.childEnv, params.asJson, params.ctx);
    missingSharedLibs = await checkMissingSharedLibs(params.browserPath);
    depsInstalled = depsCode === 0 && missingSharedLibs.length === 0;
    if (!depsInstalled) {
      depsHint = "sudo npx playwright install-deps chromium";
      if (missingSharedLibs.length > 0) {
        params.log(`Warning: missing shared libraries remain after install-deps: ${missingSharedLibs.join(", ")}. Run: ${depsHint}`);
      } else {
        params.log(`Warning: system dependency installation failed (exit ${depsCode}). Run: ${depsHint}`);
      }
    }
  } else if (missingSharedLibs.length > 0) {
    depsHint = "sudo npx playwright install-deps chromium";
    params.log(`Missing shared libraries for ${params.browserPath}: ${missingSharedLibs.join(", ")}`);
    params.log(`Install system deps with root/sudo: ${depsHint}`);
  }
  return { depsInstalled, missingSharedLibs, ...(depsHint ? { depsHint } : {}) };
}

export async function runBrowserCommand(args: string[], ctx: CliContext): Promise<void> {
  const sub = args[0] ?? "";
  if (sub !== "install") {
    throw new CliExitError(EXIT_USAGE, "Usage: anyscreendive browser install [--with-deps] [--force] [--json]");
  }
  const parsed = parseArgs({
    args: args.slice(1),
    strict: true,
    options: {
      "with-deps": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const asJson = Boolean(parsed.values.json);
  const force = Boolean(parsed.values.force);
  const withDeps = Boolean(parsed.values["with-deps"]);
  const log = (msg: string) => (asJson ? writeErr(ctx, msg) : writeOut(ctx, msg));

  const { npxCmd, binDir: nodeBinDir } = resolveSiblingNpxCommand(ctx.platform);
  const baseChildEnv = buildExecEnv(ctx.env, nodeBinDir);
  if (!force) {
    const existing = await detectChromeBinaries(ctx.platform, os.homedir(), ctx.env);
    if (existing[0]) {
      let linuxDeps: { depsInstalled: boolean; missingSharedLibs: string[]; depsHint?: string } | undefined;
      if (ctx.platform === "linux") {
        const preMissing = await checkMissingSharedLibs(existing[0]);
        if (preMissing.length > 0 || withDeps) {
          const npmSelPre = await resolveMirrorOverrideOrProbe({
            label: "npm registry",
            envValue: ctx.env.NPM_CONFIG_REGISTRY ?? ctx.env.npm_config_registry,
            envHint: "NPM_CONFIG_REGISTRY or HTTPS_PROXY",
            candidates: NPM_REGISTRY_CANDIDATES,
            probe: (url) => probeMirrorUrl(url, "/zod"),
          });
          linuxDeps = await ensureLinuxSharedLibs({
            browserPath: existing[0],
            withDeps,
            npmRegistry: npmSelPre.selected,
            npxCmd,
            childEnv: baseChildEnv,
            asJson,
            ctx,
            log,
          });
        } else {
          linuxDeps = { depsInstalled: false, missingSharedLibs: [] };
        }
      }
      emitResult(
        ctx,
        asJson,
        {
          ok: true,
          browserPath: existing[0],
          downloadHost: null,
          npmRegistry: null,
          alreadyInstalled: true,
          ...(linuxDeps ? linuxDeps : {}),
        },
        () => [
          `Browser already installed: ${existing[0]} (pass --force to reinstall Playwright Chromium)`,
          ...(linuxDeps && linuxDeps.missingSharedLibs.length > 0
            ? [`  Missing shared libs: ${linuxDeps.missingSharedLibs.join(", ")}`, `  Run: ${linuxDeps.depsHint ?? "sudo npx playwright install-deps chromium"}`]
            : []),
        ],
      );
      return;
    }
  }

  log("Probing npm and Playwright CDN mirrors...");
  const [npmSel, pwSel] = await Promise.all([
    resolveMirrorOverrideOrProbe({
      label: "npm registry",
      envValue: ctx.env.NPM_CONFIG_REGISTRY ?? ctx.env.npm_config_registry,
      envHint: "NPM_CONFIG_REGISTRY or HTTPS_PROXY",
      candidates: NPM_REGISTRY_CANDIDATES,
      probe: (url) => probeMirrorUrl(url, "/zod"),
    }),
    resolveMirrorOverrideOrProbe({
      label: "Playwright CDN",
      envValue: ctx.env.PLAYWRIGHT_DOWNLOAD_HOST,
      envHint: "PLAYWRIGHT_DOWNLOAD_HOST or HTTPS_PROXY",
      candidates: PLAYWRIGHT_MIRROR_CANDIDATES,
      probe: (url) => probeMirrorReachability(url),
      fallbackOnProbeFailure: true,
    }),
  ]);

  if (pwSel.usedFallback) {
    log("Playwright CDN probe inconclusive; falling back to default mirror order...");
  }
  const pwCandidates = pwSel.fromEnv
    ? [pwSel.selected]
    : pwSel.probes.length > 0
      ? pwSel.probes.map((p) => stripTrailingSlashes(p.url))
      : PLAYWRIGHT_MIRROR_CANDIDATES.map((u) => stripTrailingSlashes(u));
  const npmNote = npmSel.fromEnv ? " (env)" : "";
  log(`Selected npm registry: ${npmSel.selected}${npmNote}`);

  let selectedDownloadHost = pwSel.selected;
  let childEnv: NodeJS.ProcessEnv = buildExecEnv(ctx.env, nodeBinDir, { PLAYWRIGHT_DOWNLOAD_HOST: selectedDownloadHost });
  let installCode = 1;
  for (let i = 0; i < pwCandidates.length; i += 1) {
    const candidate = pwCandidates[i]!;
    selectedDownloadHost = candidate;
    childEnv = buildExecEnv(ctx.env, nodeBinDir, { PLAYWRIGHT_DOWNLOAD_HOST: candidate });
    const probeMatch = pwSel.probes.find((p) => stripTrailingSlashes(p.url) === candidate);
    const pwSpeed = probeMatch
      ? probeMatch.bytes > 0
        ? ` (${Math.round(probeMatch.bytesPerSec / 1024)} KB/s)`
        : ` (${probeMatch.elapsedMs}ms RTT)`
      : pwSel.fromEnv
        ? " (env)"
        : " (fallback)";
    log(`Selected Playwright mirror: ${candidate}${pwSpeed}`);
    installCode = await runStreamingCommand(
      npxCmd,
      ["--yes", `--registry=${npmSel.selected}`, "playwright", "install", "chromium"],
      childEnv,
      asJson,
      ctx,
    );
    if (installCode === 0) break;
    if (i + 1 < pwCandidates.length) {
      log(`Mirror ${candidate} failed (exit ${installCode}); trying fallback mirror...`);
    }
  }
  if (installCode !== 0) {
    throw new CliExitError(EXIT_ERROR, `Playwright Chromium installation failed (exit ${installCode}).`);
  }

  const found = await detectChromeBinaries(ctx.platform, os.homedir(), ctx.env);
  if (!found[0]) {
    throw new CliExitError(
      EXIT_ERROR,
      "Playwright finished installing, but no Chrome/Chromium executable was detected. Check PLAYWRIGHT_BROWSERS_PATH or set ANYSCREENDIVE_BROWSER_BIN.",
    );
  }

  const linuxDeps = ctx.platform === "linux"
    ? await ensureLinuxSharedLibs({
        browserPath: found[0],
        withDeps,
        npmRegistry: npmSel.selected,
        npxCmd,
        childEnv,
        asJson,
        ctx,
        log,
      })
    : undefined;

  emitResult(
    ctx,
    asJson,
    {
      ok: true,
      browserPath: found[0],
      downloadHost: selectedDownloadHost,
      npmRegistry: npmSel.selected,
      alreadyInstalled: false,
      ...(linuxDeps ? linuxDeps : {}),
    },
    () => [
      `Installed Playwright Chromium: ${found[0]}`,
      `  Download host: ${selectedDownloadHost}`,
      `  npm registry: ${npmSel.selected}`,
      ...(linuxDeps && linuxDeps.missingSharedLibs.length > 0
        ? [`  Missing shared libs: ${linuxDeps.missingSharedLibs.join(", ")}`, `  Run: ${linuxDeps.depsHint ?? "sudo npx playwright install-deps chromium"}`]
        : ctx.platform === "linux"
          ? [`  Shared libs: ok${linuxDeps?.depsInstalled ? " (auto-installed deps)" : ""}`]
          : []),
    ],
  );
}
