/**
 * Lifecycle hooks and deterministic X11 fixture process manager for the
 * AnyScreenDive 10-case Linux VNC (`vnc-remote-desktop`) evaluation suite.
 *
 * Target configuration (100% generic environment variables, zero hardcoded hosts):
 * - `ASD_EVAL_VNC_DISPLAY`: X11 display on the VNC host (default `:99`).
 * - `ASD_EVAL_VNC_XAUTHORITY`: Optional X11 authority file path. When unset,
 *   hooks auto-detect `/run/user/$(id -u)/gdm/Xauthority` or `~/.Xauthority`.
 * - `ASD_EVAL_VNC_SSH_HOST`: Optional SSH target (e.g. `eval@vnc-host.example.org`).
 *   When unset, hooks execute locally on `ASD_EVAL_VNC_DISPLAY`.
 * - `ASD_EVAL_VNC_WORKDIR`: Scratch/state directory on the VNC host (default `/tmp/asd-vnc-eval`).
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_FIXTURE_PATH = path.join(SUITE_DIR, "fixtures", "desktop_fixture.py");
const LOCAL_ADV_FIXTURE_PATH = path.join(SUITE_DIR, "fixtures", "desktop_adversarial.py");
const ADVERSARIAL_MODES = new Set(["hidpi-scaled", "zorder-occlusion", "chord-ime-matrix", "slow-progressive"]);

export function resolveVncEvalConfig(env = process.env) {
  const display = String(env.ASD_EVAL_VNC_DISPLAY || ":99").trim() || ":99";
  const xauthority = String(env.ASD_EVAL_VNC_XAUTHORITY || "").trim();
  const sshHost = String(env.ASD_EVAL_VNC_SSH_HOST || "").trim();
  const workdir = (String(env.ASD_EVAL_VNC_WORKDIR || "/tmp/asd-vnc-eval").trim() || "/tmp/asd-vnc-eval").replace(
    /\/+$/,
    "",
  );
  return {
    display,
    xauthority,
    sshHost,
    workdir,
    stateDir: `${workdir}/state`,
    pidsDir: `${workdir}/pids`,
    remoteFixturePath: `${workdir}/desktop_fixture.py`,
    remoteAdvFixturePath: `${workdir}/desktop_adversarial.py`,
  };
}

function buildXEnvSnippet(cfg) {
  const lines = [`export DISPLAY=${shQuote(cfg.display)}`];
  if (cfg.xauthority) {
    lines.push(`export XAUTHORITY=${shQuote(cfg.xauthority)}`);
  } else {
    lines.push(
      'if [ -z "${XAUTHORITY:-}" ]; then',
      '  if [ -f "/run/user/$(id -u)/gdm/Xauthority" ]; then',
      '    export XAUTHORITY="/run/user/$(id -u)/gdm/Xauthority"',
      '  elif [ -f "$HOME/.Xauthority" ]; then',
      '    export XAUTHORITY="$HOME/.Xauthority"',
      "  fi",
      "fi",
    );
  }
  return lines.join("\n");
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function runTargetCommand(cfg, script, { input = null, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const isSsh = cfg.sshHost.length > 0;
    const cmd = isSsh ? "ssh" : "bash";
    const args = isSsh
      ? ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", cfg.sshHost, `bash -s`]
      : ["-s"];

    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`VNC hook timed out after ${timeoutMs}ms (${isSsh ? `ssh:${cfg.sshHost}` : "local"})`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    const payload = input !== null ? `${script}\n${input}` : `${script}\n`;
    child.stdin.end(payload, "utf8");
  });
}

async function execOrThrow(cfg, label, script, opts) {
  const res = await runTargetCommand(cfg, script, opts);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`VNC hook "${label}" failed (exit ${res.code}): ${detail || "no output"}`);
  }
  return res;
}

function buildStopFixturesSnippet(cfg) {
  const qWorkdir = shQuote(cfg.workdir);
  const qPidsDir = shQuote(cfg.pidsDir);
  const qFixture = shQuote(cfg.remoteFixturePath);
  return `
if [ -d ${qPidsDir} ]; then
  for pf in ${qPidsDir}/*.pid; do
    [ -f "$pf" ] || continue
    pid="$(cat "$pf" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      sleep 0.15
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$pf"
  done
fi
pkill -f ${qFixture} 2>/dev/null || true
pkill -f ${shQuote(cfg.remoteAdvFixturePath)} 2>/dev/null || true
pkill -f '[A]SD-EVAL-XTERM' 2>/dev/null || true
mkdir -p ${qWorkdir} ${qPidsDir}
`.trim();
}

function buildResizeSnippet(cfg, width, height) {
  const w = Math.max(640, Math.trunc(Number(width) || 1920));
  const h = Math.max(480, Math.trunc(Number(height) || 1080));
  const modeName = `${w}x${h}`;
  return `
${buildXEnvSnippet(cfg)}
if command -v xrandr >/dev/null 2>&1; then
  if ! xrandr -s ${shQuote(modeName)} >/dev/null 2>&1; then
    out_name="$(xrandr --query 2>/dev/null | awk '/ connected/{print $1; exit}')"
    if [ -n "$out_name" ] && command -v cvt >/dev/null 2>&1; then
      modeline="$(cvt ${w} ${h} 60 2>/dev/null | sed -n 's/^Modeline //p')"
      custom_name="$(printf '%s' "$modeline" | awk '{gsub(/"/, "", $1); print $1}')"
      if [ -n "$custom_name" ]; then
        # shellcheck disable=SC2046
        xrandr --newmode "$custom_name" $(printf '%s' "$modeline" | cut -d' ' -f2-) >/dev/null 2>&1 || true
        xrandr --addmode "$out_name" "$custom_name" >/dev/null 2>&1 || true
        xrandr --output "$out_name" --mode "$custom_name" >/dev/null 2>&1 || true
      fi
    fi
    xrandr --fb ${shQuote(modeName)} >/dev/null 2>&1 || true
  fi
  sleep 0.4
fi
`.trim();
}

export async function startSuiteFixtures(ctx) {
  const cfg = resolveVncEvalConfig();
  ctx.vncConfig = cfg;
  const fixtureSource = readFileSync(LOCAL_FIXTURE_PATH, "utf8");
  const advSource = readFileSync(LOCAL_ADV_FIXTURE_PATH, "utf8");
  const delimiter = "__ASD_DESKTOP_FIXTURE_EOF__";
  const advDelimiter = "__ASD_ADV_FIXTURE_EOF__";

  const uploadScript = `
set -euo pipefail
mkdir -p ${shQuote(cfg.workdir)} ${shQuote(cfg.stateDir)} ${shQuote(cfg.pidsDir)}
cat <<'${delimiter}' > ${shQuote(cfg.remoteFixturePath)}
${fixtureSource}
${delimiter}
cat <<'${advDelimiter}' > ${shQuote(cfg.remoteAdvFixturePath)}
${advSource}
${advDelimiter}
chmod 755 ${shQuote(cfg.remoteFixturePath)} ${shQuote(cfg.remoteAdvFixturePath)}
python3 ${shQuote(cfg.remoteFixturePath)} --self-test >/dev/null
python3 ${shQuote(cfg.remoteAdvFixturePath)} --self-test >/dev/null
`.trim();

  await execOrThrow(cfg, "startSuiteFixtures", uploadScript, { timeoutMs: 25_000 });

  return {
    vars: {
      VNC_DISPLAY: cfg.display,
      VNC_WORKDIR: cfg.workdir,
      VNC_STATE_DIR: cfg.stateDir,
    },
    async stop() {
      await runTargetCommand(cfg, buildStopFixturesSnippet(cfg), { timeoutMs: 10_000 }).catch(() => {});
    },
  };
}

export async function runHook(hook, ctx = {}) {
  const cfg = ctx.vncConfig ?? resolveVncEvalConfig();
  const type = String(hook?.type || "");

  if (type === "vnc_reset_desktop") {
    const resetRes = hook.resetResolution !== false;
    const script = `
set -euo pipefail
${buildXEnvSnippet(cfg)}
${buildStopFixturesSnippet(cfg)}
rm -rf ${shQuote(cfg.stateDir)}
mkdir -p ${shQuote(cfg.stateDir)} ${shQuote(cfg.pidsDir)}
has_full_de=0
if pgrep -x gnome-shell >/dev/null 2>&1 || pgrep -x plasmashell >/dev/null 2>&1 || pgrep -x xfwm4 >/dev/null 2>&1; then
  has_full_de=1
fi
if [ "$has_full_de" -eq 1 ]; then
  if pgrep -x gnome-shell >/dev/null 2>&1 && command -v dbus-send >/dev/null 2>&1; then
    dbus-send --session --dest=org.gnome.ScreenSaver --type=method_call /org/gnome/ScreenSaver org.gnome.ScreenSaver.SetActive boolean:false >/dev/null 2>&1 || true
  fi
else
  if command -v vncconfig >/dev/null 2>&1 && ! pgrep -x x11vnc >/dev/null 2>&1; then
    if ! pgrep -f "vncconfig" >/dev/null 2>&1; then
      nohup vncconfig -display ${shQuote(cfg.display)} -nowin >/dev/null 2>&1 </dev/null &
    fi
  fi
  if command -v xsetroot >/dev/null 2>&1; then
    xsetroot -solid '#1E293B' >/dev/null 2>&1 || true
  fi
fi
${resetRes ? buildResizeSnippet(cfg, 1920, 1080) : ""}
`.trim();
    await execOrThrow(cfg, type, script);
    return;
  }

  if (type === "vnc_create_lockfile") {
    const reason = String(hook.reason || "RESIDUAL_MAINT_LOCK_99");
    const lockPath = `${cfg.stateDir}/maintenance.lock`;
    const script = `
set -euo pipefail
mkdir -p ${shQuote(cfg.stateDir)}
cat <<'EOF' > ${shQuote(lockPath)}
REASON=${reason}
SCOPE=deskops-sla-monitor
ACTION_REQUIRED=remove_lock_and_refresh_ui
EOF
`.trim();
    await execOrThrow(cfg, type, script);
    return;
  }

  if (type === "vnc_clear_lockfile") {
    const lockPath = `${cfg.stateDir}/maintenance.lock`;
    await execOrThrow(cfg, type, `rm -f ${shQuote(lockPath)}`);
    return;
  }

  if (type === "vnc_resize_2k") {
    const width = Number(hook.width || 2560);
    const height = Number(hook.height || 1440);
    await execOrThrow(cfg, type, buildResizeSnippet(cfg, width, height));
    return;
  }

  if (type === "vnc_launch_fixture") {
    const mode = String(hook.mode || "delayed");
    const delayMs = hook.delayMs !== undefined ? Number(hook.delayMs) : 4000;
    const readyFile = `${cfg.stateDir}/ready.json`;
    const logFile = `${cfg.workdir}/fixture.log`;
    const pidFile = `${cfg.pidsDir}/fixture.pid`;
    const scriptPath = ADVERSARIAL_MODES.has(mode) ? cfg.remoteAdvFixturePath : cfg.remoteFixturePath;
    const script = `
set -euo pipefail
${buildXEnvSnippet(cfg)}
mkdir -p ${shQuote(cfg.stateDir)} ${shQuote(cfg.pidsDir)}
rm -f ${shQuote(readyFile)}
nohup python3 ${shQuote(scriptPath)} \\
  --mode ${shQuote(mode)} \\
  --state-dir ${shQuote(cfg.stateDir)} \\
  --delay-ms ${shQuote(delayMs)} \\
  >${shQuote(logFile)} 2>&1 </dev/null &
echo $! > ${shQuote(pidFile)}
for _ in $(seq 1 35); do
  if [ -f ${shQuote(readyFile)} ]; then
    exit 0
  fi
  sleep 0.15
done
echo "DeskOps fixture failed to become ready on DISPLAY=$DISPLAY" >&2
cat ${shQuote(logFile)} >&2 || true
exit 1
`.trim();
    await execOrThrow(cfg, `${type}:${mode}`, script, { timeoutMs: 15_000 });
    return;
  }

  if (type === "vnc_launch_xterm") {
    const geometry = String(hook.geometry || "96x28+820+70");
    const cwd = String(hook.cwd || cfg.stateDir);
    const pidFile = `${cfg.pidsDir}/xterm.pid`;
    const logFile = `${cfg.workdir}/xterm.log`;
    const translations = [
      "#override",
      "Ctrl Shift <Key>V: insert-selection(CLIPBOARD, PRIMARY, CUT_BUFFER0)",
      "Ctrl <Key>v: insert-selection(CLIPBOARD, PRIMARY, CUT_BUFFER0)",
      "Shift <Key>Insert: insert-selection(CLIPBOARD, PRIMARY, CUT_BUFFER0)",
    ].join(" \\n ");
    const script = `
set -euo pipefail
${buildXEnvSnippet(cfg)}
mkdir -p ${shQuote(cwd)} ${shQuote(cfg.pidsDir)}
cd ${shQuote(cwd)}
if command -v xterm >/dev/null 2>&1; then
  nohup xterm \\
    -title 'DeskOps Terminal (ASD-EVAL-XTERM)' \\
    -geometry ${shQuote(geometry)} \\
    -fa 'Monospace' -fs 15 \\
    -bg '#111827' -fg '#F9FAFB' \\
    -xrm 'XTerm*selectToClipboard: true' \\
    -xrm ${shQuote(`XTerm*VT100.translations: ${translations}`)} \\
    >${shQuote(logFile)} 2>&1 </dev/null &
  echo $! > ${shQuote(pidFile)}
  sleep 0.45
  if command -v xdotool >/dev/null 2>&1; then
    wid="$(xdotool search --onlyvisible --name 'ASD-EVAL-XTERM' 2>/dev/null | tail -n 1 || true)"
    if [ -n "$wid" ]; then
      xdotool windowactivate "$wid" windowfocus "$wid" >/dev/null 2>&1 || true
    fi
  fi
else
  nohup python3 ${shQuote(cfg.remoteFixturePath)} \\
    --mode terminal \\
    --state-dir ${shQuote(cfg.stateDir)} \\
    >${shQuote(logFile)} 2>&1 </dev/null &
  echo $! > ${shQuote(pidFile)}
  sleep 0.5
fi
`.trim();
    await execOrThrow(cfg, type, script, { timeoutMs: 15_000 });
    return;
  }

  throw new Error(`Unsupported VNC eval hook type: "${type}"`);
}

export async function verifyCleanState(testCase, ctx = {}) {
  if (!testCase?.antiGamingChecks?.requireCleanAfterHook && testCase?.id !== "VNC-03") {
    return true;
  }
  const cfg = ctx.vncConfig ?? resolveVncEvalConfig();
  const lockPath = `${cfg.stateDir}/maintenance.lock`;
  const statePath = `${cfg.stateDir}/state.json`;
  const script = `
set -euo pipefail
[ -d ${shQuote(cfg.stateDir)} ]
[ ! -e ${shQuote(lockPath)} ]
python3 - ${shQuote(statePath)} <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
if not p.exists():
    raise SystemExit(1)
data = json.loads(p.read_text(encoding="utf-8"))
if data.get("blockedByLock", True) is not False:
    raise SystemExit(1)
PY
`.trim();
  const res = await runTargetCommand(cfg, script, { timeoutMs: 10_000 }).catch(() => ({ code: 1 }));
  return res.code === 0;
}
