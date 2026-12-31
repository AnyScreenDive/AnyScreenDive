import { parseArgs } from "node:util";
import os from "node:os";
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

export const PLAYWRIGHT_RANGE_PROBE_PATH = "/builds/cft/161.0.8219.4/linux64/chrome-linux64.zip";
const RANGE_PROBE_BYTES = 262_144;
const PROBE_TIMEOUT_MS = 4_500;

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
}): Promise<MirrorSelection> {
  const override = params.envValue?.trim();
  if (override) {
    return { selected: stripTrailingSlashes(override), fromEnv: true, probes: [] };
  }
  const probes = await Promise.all(params.candidates.map((cand) => params.probe(cand)));
  const ranked = rankMirrorsByThroughput(probes);
  if (!ranked[0]) {
    throw new CliExitError(
      EXIT_ERROR,
      `No reachable ${params.label} mirror found (${params.candidates.join(", ")}). Check network/proxy or set ${params.envHint}.`,
    );
  }
  return { selected: stripTrailingSlashes(ranked[0].url), fromEnv: false, probes: ranked };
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

async function canRunPasswordlessSudo(): Promise<boolean> {
  const res = await execa("sudo", ["-n", "true"], { reject: false, timeout: 3_000, windowsHide: true }).catch(() => null);
  return Boolean(res && res.exitCode === 0);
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

  if (!force) {
    const existing = await detectChromeBinaries(ctx.platform, os.homedir(), ctx.env);
    if (existing[0]) {
      emitResult(
        ctx,
        asJson,
        {
          ok: true,
          browserPath: existing[0],
          downloadHost: null,
          npmRegistry: null,
          alreadyInstalled: true,
        },
        () => `Browser already installed: ${existing[0]} (pass --force to reinstall Playwright Chromium)`,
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
      probe: (url) => probeMirrorUrl(url, PLAYWRIGHT_RANGE_PROBE_PATH, RANGE_PROBE_BYTES),
    }),
  ]);

  const pwCandidates = pwSel.fromEnv ? [pwSel.selected] : pwSel.probes.map((p) => stripTrailingSlashes(p.url));
  const npmNote = npmSel.fromEnv ? " (env)" : "";
  log(`Selected npm registry: ${npmSel.selected}${npmNote}`);

  const npxCmd = ctx.platform === "win32" ? "npx.cmd" : "npx";
  let selectedDownloadHost = pwSel.selected;
  let childEnv: NodeJS.ProcessEnv = { ...ctx.env, PLAYWRIGHT_DOWNLOAD_HOST: selectedDownloadHost };
  let installCode = 1;
  for (let i = 0; i < pwCandidates.length; i += 1) {
    const candidate = pwCandidates[i]!;
    selectedDownloadHost = candidate;
    childEnv = { ...ctx.env, PLAYWRIGHT_DOWNLOAD_HOST: candidate };
    const probeMatch = pwSel.probes.find((p) => stripTrailingSlashes(p.url) === candidate);
    const pwSpeed = probeMatch ? ` (${Math.round(probeMatch.bytesPerSec / 1024)} KB/s)` : " (env)";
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

  let depsInstalled = false;
  let depsHint: string | undefined;
  if (ctx.platform === "linux") {
    const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
    const shouldInstallDeps = withDeps || isRoot;
    if (shouldInstallDeps && (isRoot || await canRunPasswordlessSudo())) {
      const depsArgs = ["--yes", `--registry=${npmSel.selected}`, "playwright", "install-deps", "chromium"];
      const cmd = isRoot ? npxCmd : "sudo";
      const fullArgs = isRoot ? depsArgs : ["-n", npxCmd, ...depsArgs];
      const depsCode = await runStreamingCommand(cmd, fullArgs, childEnv, asJson, ctx);
      depsInstalled = depsCode === 0;
      if (!depsInstalled) {
        depsHint = "sudo npx playwright install-deps chromium";
        log(`Warning: system dependency installation failed (exit ${depsCode}). Run: ${depsHint}`);
      }
    } else if (withDeps || !(await detectChromeBinaries(ctx.platform, os.homedir(), ctx.env))[0]) {
      depsHint = "sudo npx playwright install-deps chromium";
      log(`Linux shared library hint (run once if Chromium fails to start): ${depsHint}`);
    } else {
      depsHint = "sudo npx playwright install-deps chromium";
    }
  }

  const found = await detectChromeBinaries(ctx.platform, os.homedir(), ctx.env);
  if (!found[0]) {
    throw new CliExitError(
      EXIT_ERROR,
      "Playwright finished installing, but no Chrome/Chromium executable was detected. Check PLAYWRIGHT_BROWSERS_PATH or set ANYSCREENDIVE_BROWSER_BIN.",
    );
  }

  emitResult(
    ctx,
    asJson,
    {
      ok: true,
      browserPath: found[0],
      downloadHost: selectedDownloadHost,
      npmRegistry: npmSel.selected,
      alreadyInstalled: false,
      ...(ctx.platform === "linux" ? { depsInstalled, ...(depsHint ? { depsHint } : {}) } : {}),
    },
    () => [
      `Installed Playwright Chromium: ${found[0]}`,
      `  Download host: ${selectedDownloadHost}`,
      `  npm registry: ${npmSel.selected}`,
      ...(ctx.platform === "linux" && !depsInstalled && depsHint ? [`  If shared libs are missing, run: ${depsHint}`] : []),
    ],
  );
}
