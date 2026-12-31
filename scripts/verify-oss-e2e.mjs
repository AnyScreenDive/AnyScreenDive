#!/usr/bin/env node
// E2E verification plan & preflight generator (checks Core reachability and emits plan.json).
// For live automated 30-case evaluation execution, run:
//   node evals/run-eval.mjs --suite all
//   node evals/run-eval-webui.mjs --suite chrome|vnc|android
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = Number(process.env.ANYSCREENDIVE_PORT || "19627");

const TARGET_SCENARIOS = {
  "usb-android": {
    pluginId: "usb-android",
    description: "Real USB Android stream, input, multi-step Skydive task, report & MP4 recording",
    artifacts: ["summary.json", "digest.txt", "report.html", "recording.mp4"],
  },
  "chrome-cdp": {
    pluginId: "chrome-cdp",
    description: "Managed Chrome CDP screencast, instance-crud, network mock, diagnostics & Skydive task",
    artifacts: ["summary.json", "digest.txt", "report.html", "recording.mp4"],
  },
  vnc: {
    pluginId: "vnc-remote-desktop",
    description: "Real Linux VNC RFB 3.8 dirty-rect 0x30 stream, /screenshot synthesis & Skydive task",
    artifacts: ["summary.json", "digest.txt", "report.html", "recording.mp4"],
  },
};

const DRILL_SCENARIOS = {
  sigkill: "SIGKILL Core during active task: verify Python/spawn-provider exit <= 5s and zero orphans on restart",
  "wake-network": "Trigger wake/network shift: verify active streams self-heal without reconnect storms",
  "vnc-late-join": "Join second viewer to active VNC stream: verify late-joiner renders without full-frame spike on synced viewer",
  "hung-plugin": "Hang one plugin listDevices: verify GET /api/v1/devices returns healthy plugins within 1.5s",
};

function parseArgs(argv) {
  const opts = { target: "all", drill: "all", out: path.join(REPO_ROOT, "runs", "e2e"), list: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--list") opts.list = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--target") opts.target = argv[++i] ?? "";
    else if (a === "--drill") opts.drill = argv[++i] ?? "";
    else if (a === "--out") opts.out = path.resolve(argv[++i] ?? "");
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/verify-oss-e2e.mjs [--list] [--dry-run] [--target usb-android|chrome-cdp|vnc|all] [--drill sigkill|wake-network|vnc-late-join|hung-plugin|all] [--out <dir>]");
      process.exit(0);
    } else {
      console.error(`ERROR: Unknown argument '${a}'.`);
      process.exit(2);
    }
  }
  if (opts.target !== "all" && !(opts.target in TARGET_SCENARIOS)) {
    console.error(`ERROR: Invalid --target '${opts.target}'.`);
    process.exit(2);
  }
  if (opts.drill !== "all" && !(opts.drill in DRILL_SCENARIOS)) {
    console.error(`ERROR: Invalid --drill '${opts.drill}'.`);
    process.exit(2);
  }
  return opts;
}

function selectedKeys(map, choice) {
  return choice === "all" ? Object.keys(map) : [choice];
}

async function probeCoreHealth(port) {
  const url = `http://127.0.0.1:${port}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return { reachable: res.ok, status: res.status, url };
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err), url };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const targets = selectedKeys(TARGET_SCENARIOS, opts.target);
  const drills = selectedKeys(DRILL_SCENARIOS, opts.drill);

  if (opts.list) {
    console.log(JSON.stringify({ targets: TARGET_SCENARIOS, drills: DRILL_SCENARIOS }, null, 2));
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(opts.out, stamp);
  const health = await probeCoreHealth(DEFAULT_PORT);
  const plan = {
    startedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    port: DEFAULT_PORT,
    coreHealth: health,
    targets: targets.map((k) => ({ id: k, ...TARGET_SCENARIOS[k], status: opts.dryRun ? "planned" : "pending_harness" })),
    drills: drills.map((k) => ({ id: k, description: DRILL_SCENARIOS[k], status: opts.dryRun ? "planned" : "pending_harness" })),
  };

  if (opts.dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  fs.mkdirSync(runDir, { recursive: true });
  const manifestPath = path.join(runDir, "plan.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

  if (!health.reachable) {
    console.error(`BLOCKED: Core is not reachable at ${health.url}. Start AnyScreenDive Core and attach real devices before running M2/M3 verification. Plan archived at ${manifestPath}`);
    process.exit(1);
  }

  console.error(
    `INFO: Core is reachable at ${health.url}. Plan archived at ${manifestPath}.\n` +
      "Run live evaluations via:\n" +
      "  node evals/run-eval.mjs --suite all\n" +
      "  node evals/run-eval-webui.mjs --suite chrome",
  );
  process.exit(0);
}

await main();
