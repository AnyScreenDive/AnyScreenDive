/**
 * Android adb, Python 3.12 discovery, and upstream AppSim verify_bridge.py process helpers.
 * Node 24 ESM using only `node:*` standard library modules.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
export const BRIDGE_PATH = path.join(THIS_DIR, "verify_bridge.py");

const ADB_BIN = () => process.env.ADB_BIN || process.env.ANDROID_ADB || "adb";

export const APPSIM_SETUP_CMD =
  "mkdir -p ~/.cache/anyscreendive-benchmarks && git clone https://github.com/Acrab-Agentic-Labs/AppSim.git ~/.cache/anyscreendive-benchmarks/AppSim && python3.12 -m venv ~/.cache/anyscreendive-benchmarks/appsim-venv && ~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -r ~/.cache/anyscreendive-benchmarks/AppSim/requirements.txt && ~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -e ~/.cache/anyscreendive-benchmarks/AppSim";

export function expandHome(rawPath) {
  let text = String(rawPath ?? "").trim();
  if (!text) return text;
  if (text === "~") return os.homedir();
  if (text.startsWith("~/") || text.startsWith("~\\")) text = path.join(os.homedir(), text.slice(2));
  return path.resolve(text);
}

export function runProcess(command, args, { timeoutMs = 60_000, signal, env } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timer = null;
    let stdout = "";
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      try {
        child?.kill("SIGKILL");
      } catch {
        // Ignore exit race.
      }
      finish({ code: 130, stdout, stderr: stderr || "aborted", aborted: true });
    };
    try {
      child = spawn(command, args, { env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore exit race.
        }
        finish({ code: 124, stdout, stderr: `${stderr}\n timed out after ${timeoutMs}ms`.trim(), timedOut: true });
      }, timeoutMs);
    }
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => finish({ code: 127, stdout, stderr: err instanceof Error ? err.message : String(err) }));
    child.on("close", (code) => finish({ code: typeof code === "number" ? code : 1, stdout, stderr }));
  });
}

export async function runAdb(deviceId, args, opts = {}) {
  if (!deviceId) throw new Error("runAdb requires deviceId/serial");
  return runProcess(opts.adbBin || ADB_BIN(), ["-s", String(deviceId), ...args], opts);
}

export async function listInstalledPackages(deviceId, opts = {}) {
  const res = await runAdb(deviceId, ["shell", "pm", "list", "packages"], { timeoutMs: 30_000, ...opts });
  if (res.code !== 0) {
    throw new Error(`adb pm list packages failed: ${(res.stderr || res.stdout).trim() || `exit ${res.code}`}`);
  }
  const packages = new Set();
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^package:([A-Za-z0-9_.]+)$/);
    if (match) packages.add(match[1]);
  }
  return packages;
}

export async function isPackageDebuggable(deviceId, packageName, opts = {}) {
  const [dumpsys, runAs] = await Promise.all([
    runAdb(deviceId, ["shell", "dumpsys", "package", packageName], { timeoutMs: 30_000, ...opts }),
    runAdb(deviceId, ["shell", "run-as", packageName, "id"], { timeoutMs: 15_000, ...opts }),
  ]);
  const looksDebuggable = /\bDEBUGGABLE\b/.test(`${dumpsys.stdout}\n${dumpsys.stderr}`);
  const runAsText = `${runAs.stdout}\n${runAs.stderr}`;
  const runAsOk =
    runAs.code === 0 &&
    !/not debuggable|unknown package|Package .* not found/i.test(runAsText) &&
    /uid=/.test(runAsText);
  const debuggable = looksDebuggable || runAsOk;
  return {
    debuggable,
    looksDebuggable,
    runAsOk,
    detail: debuggable
      ? `package ${packageName} is debuggable (${looksDebuggable ? "dumpsys flags" : "run-as ok"})`
      : `package ${packageName} is not debuggable (dumpsys=${dumpsys.code}, run-as=${runAs.code})`,
  };
}

export async function findPython() {
  const explicit = String(process.env.ASD_APPSIM_PYTHON ?? "").trim();
  const explicitBin = explicit && (explicit === "~" || explicit.startsWith("~/")) ? expandHome(explicit) : explicit;
  const candidates = [
    ...(explicitBin ? [explicitBin] : []),
    path.join(os.homedir(), ".cache", "anyscreendive-benchmarks", "appsim-venv", "bin", "python"),
    path.join(REPO_ROOT, "skydive/.venv/bin/python"),
    "python3.12",
    "python3",
  ];
  for (const bin of [...new Set(candidates)]) {
    const res = await runProcess(bin, ["--version"], { timeoutMs: 8000 });
    if (res.code !== 0) continue;
    const match = `${res.stdout} ${res.stderr}`.match(/Python\s+(\d+)\.(\d+)(?:\.(\d+))?/);
    const version = match ? `${match[1]}.${match[2]}${match[3] ? `.${match[3]}` : ""}` : null;
    const major = match ? Number(match[1]) : 0;
    const minor = match ? Number(match[2]) : 0;
    return { bin, version, ok: major > 3 || (major === 3 && minor >= 12) };
  }
  return { bin: null, version: null, ok: false };
}

export function findAppsimDir() {
  const bases = [];
  const envDir = String(process.env.ASD_APPSIM_DIR ?? "").trim();
  if (envDir) bases.push(envDir);
  bases.push(path.join(os.homedir(), ".cache", "anyscreendive-benchmarks", "AppSim"));
  for (const raw of bases) {
    const expanded = expandHome(raw);
    for (const candidate of [path.join(expanded, "src"), expanded]) {
      try {
        if (fs.statSync(path.join(candidate, "appsim", "tasks", "__init__.py")).isFile()) return candidate;
      } catch {
        // Try next candidate.
      }
    }
  }
  return null;
}

export function runBridgeProcess(pythonBin, action, payload, { appsimDir, signal, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (appsimDir) env.ASD_APPSIM_DIR = appsimDir;
    let child;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      try {
        child?.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      finish({ ok: false, errorCode: "BRIDGE_ABORTED", reason: "bridge call aborted" });
    };
    try {
      child = spawn(pythonBin, [BRIDGE_PATH, "--action", action], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, errorCode: "BRIDGE_SPAWN_FAILED", reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore.
      }
      finish({ ok: false, errorCode: "BRIDGE_TIMEOUT", reason: `bridge ${action} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => finish({ ok: false, errorCode: "BRIDGE_SPAWN_FAILED", reason: err.message }));
    child.on("close", (code) => {
      let parsed = null;
      try {
        parsed = stdout.trim() ? JSON.parse(stdout) : null;
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === "object") return finish(parsed);
      finish({
        ok: false,
        errorCode: "BRIDGE_INVALID_OUTPUT",
        reason: `bridge ${action} exited ${code}: ${(stderr || stdout).trim().slice(-400) || "no output"}`,
      });
    });
    child.stdin.end(JSON.stringify(payload ?? {}));
  });
}

export async function callBridge(action, payload, opts = {}) {
  const py = opts.pythonBin ? { bin: opts.pythonBin } : await findPython();
  if (!py.bin) {
    return {
      ok: false,
      errorCode: "PYTHON_NOT_FOUND",
      reason: `Python 3.12 executable not found; set up the standard AppSim venv: ${APPSIM_SETUP_CMD}`,
    };
  }
  return runBridgeProcess(py.bin, action, payload, { ...opts, appsimDir: opts.appsimDir ?? findAppsimDir() });
}
