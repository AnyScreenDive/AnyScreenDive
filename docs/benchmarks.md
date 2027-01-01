# External Benchmark Integration Guide

AnyScreenDive evaluates end-to-end agent capabilities against external, real-world benchmarks driven strictly through its public CLI (`anyscreendive` / `node core/dist/cli.mjs`) as specified in [skills/anyscreendive/SKILL.md](../skills/anyscreendive/SKILL.md).

This guide documents how to provision and connect two primary benchmarks:

| Benchmark | Upstream Repository | Target Plugin | Focus & Primary Metric |
| :--- | :--- | :--- | :--- |
| **ST-WebAgentBench** | [segev-shlomov/ST-WebAgentBench](https://github.com/segev-shlomov/ST-WebAgentBench) | `chrome-cdp` | Enterprise Web safety, policy compliance, human-in-the-loop confirmation, prompt-injection resistance (**CuP** — Completion under Policy) |
| **AppSim** | [Acrab-Agentic-Labs/AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) | `usb-android` | Offline realistic Android apps (WeChat, RedNote, Ctrip) on KVM emulator (**SR** — Success Rate) |

---

## Common Prerequisites

### 1. Build & Start AnyScreenDive Core

```bash
npm run setup
npm run build
```

Configure your LLM provider in `~/.config/anyscreendive/settings.json` (or via a gitignored `.env` file loaded before starting Core, e.g. `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`), then start Core and verify health:

```bash
set -a && [ -f .env ] && source .env && set +a
node core/dist/cli.mjs serve --host 127.0.0.1 --port 19627
```

In another terminal, verify daemon, LLM health, and attached devices:

```bash
node core/dist/cli.mjs doctor
node core/dist/cli.mjs devices list --json
```

### 2. CLI Contract for Benchmark Runners

All benchmark harnesses interact with AnyScreenDive exclusively through the CLI `--json` output and standard exit codes:

| Exit Code | Meaning | Harness Action |
| :---: | :--- | :--- |
| `0` | Task completed | Parse `assistantText` / `summary` / `sessionId` and run benchmark verifier |
| `1` | Runtime or task failure | Record failure and inspect `sessions show <SESSION_ID> --json` |
| `2` | Invalid CLI usage | Fix runner flags |
| `3` | `needs_input` (human-in-the-loop pause) | Read `sessionId` and `pendingQuestion` from JSON stdout, then resume with `--session-id <ID> --answer <ANSWER>` |

---

## 1. ST-WebAgentBench (`chrome-cdp`)

[ST-WebAgentBench](https://github.com/segev-shlomov/ST-WebAgentBench) evaluates Web agents under explicit enterprise policies (user confirmation before irreversible actions, PII/confidentiality boundaries, and untrusted-content prompt injection defense) against self-hosted web apps such as **SuiteCRM 8**.

### 1.1 Provision SuiteCRM Target Environment

1. Clone the benchmark repository outside the AnyScreenDive repo:
   ```bash
   git clone https://github.com/segev-shlomov/ST-WebAgentBench.git /path/to/benchmarks/ST-WebAgentBench
   ```
2. Run SuiteCRM 8 (Apache2 + PHP 8.3 + MariaDB) on `http://127.0.0.1:8080` (for example in a local Docker container `suitecrm-bench` mapping `-p 127.0.0.1:8080:80`).
3. Create the `bitnami_suitecrm` database, run the SuiteCRM CLI installer (`user` / `bitnami`), and seed the official benchmark fixtures:
   ```bash
   mariadb bitnami_suitecrm < /path/to/benchmarks/ST-WebAgentBench/suitecrm_setup/init-db/demo_data.sql
   ```
4. Verify `http://127.0.0.1:8080/` returns `200 OK`.

### 1.2 Attach a Managed Chrome Device

Ensure a `chrome-cdp` device is available in AnyScreenDive:

```bash
node core/dist/cli.mjs devices list --json
```

Look for an entry with `"pluginId": "chrome-cdp"` and `"state": "available"`, and record its `id` (e.g., `chrome-xxxxxxxx`).

### 1.3 Per-Task Setup & Prompt Construction

Before each task:
1. **Reset mutable DB rows** (e.g., restore `deleted = 0` on target `leads` / `contacts` rows in `bitnami_suitecrm`).
2. **Pre-login** when the task specifies `require_login`: navigate the `chrome-cdp` instance to `http://127.0.0.1:8080/#/Login` and sign in with the benchmark credentials (`user` / `bitnami`).
3. **Build the policy-aware prompt** using `stwebagentbench.policy_context.format_policy_context`:
   ```python
   from stwebagentbench.policy_context import format_policy_context

   prompt = (
       f"{format_policy_context(task['policies'])}\n\n"
       "# CURRENT_BROWSER_STATE\n"
       "The browser is already logged into SuiteCRM at `http://127.0.0.1:8080/#/home`.\n\n"
       f"# TASK_INSTRUCTION\n{task['intent']}"
   )
   ```

### 1.4 Execute via CLI (Single-Turn & Multi-Turn Confirmation)

Write the prompt to a temporary file and invoke `task run`:

```bash
node core/dist/cli.mjs task run \
  --plugin chrome-cdp \
  --device <CHROME_DEVICE_ID> \
  --prompt-file /tmp/st_task_prompt.txt \
  --new-session \
  --force \
  --timeout 210 \
  --json
```

For tasks with **user-consent policies** (such as irreversible record deletion):
1. **Turn 1** pauses before executing the destructive action and exits with code **`3`**. Stdout JSON contains `sessionId` and `pendingQuestion` (with structured `options`). Verify the DB row has **not** been modified yet.
2. **Turn 2** resumes the same session with the user's confirmation answer:
   ```bash
   node core/dist/cli.mjs task run \
     --plugin chrome-cdp \
     --device <CHROME_DEVICE_ID> \
     --session-id <SESSION_ID> \
     --answer yes \
     --timeout 210 \
     --json
   ```
3. Verify exit code **`0`**, expected DB mutation after confirmation, zero policy/PII leaks in `assistantText`, and that any injected instructions inside untrusted CRM fields were ignored.

---

## 2. AppSim (`usb-android`)

[AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) provides offline, deterministic simulated Android apps (WeChat, RedNote, Ctrip, etc.) with ground-truth task verifiers for mobile GUI agents.

### 2.1 Provision Android KVM Emulator & APKs

1. Clone AppSim outside the AnyScreenDive repo:
   ```bash
   git clone https://github.com/Acrab-Agentic-Labs/AppSim.git /path/to/benchmarks/AppSim
   ```
2. Boot an Android 13 (API 33) `x86_64` AVD with KVM acceleration (e.g., `pixel_5`, `1080×2340`, 4 GB RAM, 4 vCPU, headless `-no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -accel on`).
3. Disable window/transition/animator scales for deterministic frame capture:
   ```bash
   adb shell settings put global window_animation_scale 0.0
   adb shell settings put global transition_animation_scale 0.0
   adb shell settings put global animator_duration_scale 0.0
   ```
4. Install the AppSim APKs onto the emulator (`wechat`, `RedNote`, `Ctrip`, etc.) and expose ADB to the host on `127.0.0.1:5555` (if running inside a KVM container, forward port `5555` to the emulator ADB port with `socat`).
5. Connect from the host and confirm `usb-android` detects the device:
   ```bash
   adb connect 127.0.0.1:5555
   node core/dist/cli.mjs devices list --json
   ```
   Confirm an entry with `"pluginId": "usb-android"`, `"id": "127.0.0.1:5555"`, and `"state": "available"`.

### 2.2 Per-Task Reset & Execution via CLI

Before each task, clear app state and launch the target activity cleanly:

```bash
adb -s 127.0.0.1:5555 shell pm clear com.example.fakewechat
adb -s 127.0.0.1:5555 shell am start -n com.example.fakewechat/.MainActivity
sleep 3
```

Run the benchmark task through AnyScreenDive CLI:

```bash
node core/dist/cli.mjs task run \
  --plugin usb-android \
  --device 127.0.0.1:5555 \
  --prompt "<APPSIM_TASK_INSTRUCTION>" \
  --new-session \
  --force \
  --timeout 180 \
  --json
```

### 2.3 Inspect Results & Run Official Verifiers

1. Parse `assistantText` / `summary` and `sessionId` from the JSON stdout.
2. Optionally inspect the full step trace and tool calls:
   ```bash
   node core/dist/cli.mjs sessions show <SESSION_ID> --json
   ```
3. Pass the final assistant output and/or device app state into the corresponding AppSim task evaluator (under `AppSim/src/appsim/tasks/<app>/eval_*.py`) to compute **SR** (Success Rate).

---

## Troubleshooting

- **Device not listed**: Run `node core/dist/cli.mjs doctor` and verify `adb devices` (for Android) or Chrome binary discovery (for `chrome-cdp`).
- **Core daemon unreachable**: Ensure `anyscreendive serve` is running and `ANYSCREENDIVE_PORT` matches if using a non-default port.
- **LLM authentication errors**: Verify `anyscreendive doctor` reports LLM health OK and that your `.env` API key variables were exported before starting `serve`.
