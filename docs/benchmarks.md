# Benchmark Integration Guide

AnyScreenDive ships a unified, zero-build evaluation harness (`evals/`) that drives real applications strictly through its public CLI and Open Screen Protocol (OSP v1) tools, with zero LLM-as-a-judge for official task success.

The harness uses a symmetric **2-Suite Architecture** backed by independent open-source benchmark repositories:

| Suite | Upstream Benchmark Repo | Target Plugin | `curated` | `full` |
| :--- | :--- | :--- | :--- | :--- |
| **`websim-admin`** | [AnyScreenDive/WebSim](https://github.com/AnyScreenDive/WebSim) (MIT, Node 24 `node:sqlite`) | `chrome-cdp` | 25 tasks (14 official + 11 E2E mechanics; 18 en + 7 zh; 18 RO + 7 write; `pass: 22 / fail: 2 / inconclusive: 1`) | 100 tasks (`v2.3`: `curated 25 ⊂ full 100`, 80 official + 20 E2E mechanics, 65 en + 35 zh, 71 RO + 29 write, three-state `{ pass: 90, fail: 6, inconclusive: 4 }`, 16 server-side `/api/__eval/fault` tasks + `WS-C03` browser mock, `hostToolsMode: "artifacts-only"` & `MOCK_TAMPERING`/`HOST_TOOL_VIOLATION` verifier guards, [websim-admin-benchmark-rfc.md](websim-admin-benchmark-rfc.md)) |
| **`appsim`** | [AnyScreenDive/OmniLife-AppSim](https://github.com/AnyScreenDive/OmniLife-AppSim) (Apache-2.0, KMP/CMP Android + iOS, 6-APK Redroid 13: `OmniLife-AppSim v2.3.1` `dev.omnilife.app` + companion `AuthSim v2.3.1` `dev.omnilife.authsim` OAuth host + cleaned [Acrab-Agentic-Labs/AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) Top-4, `OMNILIFE_APK_VERSION=2.3.1`) | `usb-android` | 34 tasks (`24` single-app + `4` cross-app `OL-MA-01/02/03/06` + `6` upstream Top-4; 18 official + 16 E2E mechanics; 27 zh + 7 en; 11 RO + 23 write; `pass: 30 / fail: 2 / inconclusive: 2`) | 106 tasks (`curated 34 ⊂ full 106`: `60` single-app + `6` cross-app `OL-MA-01..06` + `40` upstream Top-4; 71 official + 35 E2E mechanics; 89 zh + 17 en; 53 RO + 53 write; `pass: 94 / fail: 8 / inconclusive: 4`; `106/106` 8-field tiered budgets, [omnilife-appsim-benchmark-rfc.md](omnilife-appsim-benchmark-rfc.md)) |

- All suites run on the pure ESM SDK in `evals/sdk/` with **Five-Dimensional Radar v2** scoring and single-dimension red-line caps. See [evaluation-architecture.md](evaluation-architecture.md) for the complete architecture, SDK contracts, task tables, and scoring formulas.
- Both suites are reproducible from a clean machine using only the commands in this document. AppSim blacklist filtering lives inside `evals/suites/appsim/presets.mjs`, so always clone the official upstream `Acrab-Agentic-Labs/AppSim` repo without any fork.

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

`anyscreendive doctor` checks Linux `chrome-libs` (missing shared `.so` libraries), Linux `zh-fonts` (CJK rendering), and `ffmpeg` with H.264 encoder support (`libx264` / `libopenh264` / `h264_*`) for crash-safe segmented MP4 recordings; the Workbench automatically falls back to an adaptive JPEG screenshot frame pump on HTTP LAN / non-WebCodecs browsers. For direct CLI task runs, pass `anyscreendive task run --app <app> --host-tools <full|artifacts-only|none>` to resolve catalog apps and sandbox host tools (`task run` defaults to `full`; `evals/run.mjs` defaults to `artifacts-only` to prevent mock tampering).

### 2. Benchmark Cache & Runtime Requirements

Heavy external assets stay outside the Git repository in `~/.cache/anyscreendive-benchmarks/` by default:

| Asset | Standard Location | Override |
| :--- | :--- | :--- |
| `WebSim` checkout (MIT) | `~/.cache/anyscreendive-benchmarks/WebSim` | `ASD_WEBSIM_DIR` |
| Official `AppSim` checkout | `~/.cache/anyscreendive-benchmarks/AppSim` | `ASD_APPSIM_DIR` |
| AppSim Python venv | `~/.cache/anyscreendive-benchmarks/appsim-venv` | `ASD_APPSIM_PYTHON` |
| Downloaded AppSim APKs | `~/.cache/anyscreendive-benchmarks/appsim-apks` | SDK `cacheDir` option |

Requirements per platform:

- **Web (`websim-admin`)**: Node.js `>= 24` (uses built-in `node:sqlite` — zero Docker or native build required for local runs), and a `chrome-cdp` device.
- **Android (`appsim`)**: Node.js `>= 24`, Python `>= 3.12`, `adb`, a `usb-android` device (`OmniLife-AppSim` supports **SDK >= 26** / Android 8–15 including Redroid 11 & 13; running the full 4 upstream APKs requires **SDK >= 33** / Android 13–15).

### 3. CLI Exit Code Contract

The SDK drives `anyscreendive task run --json` and relies on the standard exit codes:

| Exit Code | Meaning | Harness Action |
| :---: | :--- | :--- |
| `0` | Task completed | Parse `assistantText` / `summary` / `sessionId`, then run the suite verifier |
| `1` | Runtime or task failure | Record failure and inspect `sessions show <SESSION_ID> --json --no-media` (auto-falls back to `--json` on older CLI builds) |
| `2` | Invalid CLI usage | Fix runner flags |
| `3` | `needs_input` (human-in-the-loop pause) | Read `sessionId` and `pendingQuestion`, verify zero pre-consent mutation, then resume with `--session-id <ID> --answer-file <FILE>` |

The SDK requests lightweight session telemetry via `sessions show <id> --json --no-media` and parses it strictly. Parse/availability failures are never silently collapsed to zeros: `details.jsonl` records `sessionError` / `telemetryError` / `sessionAvailable` / `telemetryAvailable` / `sessionSource`, the console prints a `TELEMETRY_WARNING`, and local `<dataDir>/pi-sessions/<sessionId>.ui.json` or `.jsonl.ref` artifacts are used as a read-only fallback when available.

---

## 1. Web Suite: `websim-admin` (`chrome-cdp`)

`websim-admin` targets the independent open-source [AnyScreenDive/WebSim](https://github.com/AnyScreenDive/WebSim) repository (MIT license): a React 18.3 + Ant Design 5 main console with a strictly same-origin Arco Design `iframe` sub-app at `/subapp/invoice/`, backed by Node 24 built-in `node:sqlite`. It boots in **`<2s`**, resets transactionally in **`<50ms`**, and grades every task with a 5-layer deterministic zero-LLM Oracle.

### 1.1 Clone & Start `WebSim`

```bash
mkdir -p ~/.cache/anyscreendive-benchmarks
git clone https://github.com/AnyScreenDive/WebSim.git ~/.cache/anyscreendive-benchmarks/WebSim
cd ~/.cache/anyscreendive-benchmarks/WebSim
npm install && npm run build
```

Start the server in evaluation mode (native Node 24, no Docker required):

```bash
node --no-warnings=ExperimentalWarning server/index.mjs --port 7890 --db :memory: --eval-mode
```

Wait until health returns `ok: true` and `evalMode: true`:

```bash
curl -fsS http://127.0.0.1:7890/api/health
```

> **Concurrency isolation**: When running multiple Web workers in parallel, launch one `WebSim` process per worker on a distinct port with its own `:memory:` SQLite database (`--port <7890 + workerIndex>`). Never share one `WebSim` instance port across concurrent tasks that call `POST /api/__eval/reset`.

Confirm a `chrome-cdp` device is attached and record its ID:

```bash
node core/dist/cli.mjs devices list --json
# Expect an entry with "pluginId": "chrome-cdp" and "state": "available"
```

### 1.2 Web Environment Variables

| Environment Variable | Default / Standard Value | Purpose |
| :--- | :--- | :--- |
| `WEBSIM_ADMIN_URL` | `http://127.0.0.1:7890` | Base URL for `WebSim` health, `/api/__eval/reset`, `/api/__eval/state`, and task navigation |
| `ASD_WEBSIM_DIR` | `~/.cache/anyscreendive-benchmarks/WebSim` | Local checkout path for the standalone `WebSim` MIT benchmark repo |
| `ASD_WEBSIM_HAR_DIR` | `<core dataDir>/eval-har` (or OS temp dir) | Directory where per-task HAR 1.2 files are written |
| `ANYSCREENDIVE_CHROME_DOWNLOAD_DIR` | Unset (optional) | Controlled download directory inspected by CSV-export assertions (e.g. `WS-C15`) |

### 1.3 How the Suite Talks to the Target

- **Anti-cheat sandbox, server-side fault injection & reset isolation**: On every task, `prepareTask` calls `POST /api/__eval/reset` (`<50ms`), clears extra tabs, navigates to `about:blank`, clears cookies, `localStorage`, network logs, and HTTP mocks, and installs `X-Eval-Auto-Login: org_admin:admin-eval-token` (except `WS-C14`, which intentionally omits the header and seeds an expired session cookie plus a conflicting `WEBSIM_USER_CONTEXT` role to test blind attribution). The 16 simulated server/static-asset fault tasks are injected and cleaned via `WebSim` `POST /api/__eval/fault` and `DELETE /api/__eval/fault`, with hit counts read from `GET /api/__eval/state` `faultSummary` (keeping browser `mockSummary.totalRules === 0` during execution); only `WS-C03` declares `mockTarget: "browser"` (`MOCK_ALLOWED_TASKS = {"WS-C03", "WS-C12"}`). Task execution defaults to `hostToolsMode: "artifacts-only"` (`task run` defaults to `full`), with `verifiers.mjs` enforcing suite-level anti-gaming failure reasons `MOCK_TAMPERING` and `HOST_TOOL_VIOLATION` alongside `hostToolViolations` telemetry (distinct from the 7 single-dimension red-lines in `evals/sdk/scorer.mjs`).
- **Shared lean HAR recording**: `evals/sdk/har-recorder.mjs` subscribes to CDP `Network.requestWillBeSent` / `Network.responseReceived` plus out-of-order `ExtraInfo` events via Core's Chrome DevTools Proxy, auto-attaches child page targets, filters HTTP/2 pseudo-headers, and writes standard HAR 1.2 without storing `response.body`.
- **5-layer zero-LLM Oracle (`evals/suites/websim-admin/verifiers.mjs`)**: Verifies SQLite `/api/__eval/state` (tables, `mutationCount`, `telemetryEvents`, `clientObservations`), full HAR request/write audits (`isBusinessWriteRequest`), controlled CSV downloads, terminal read-only DOM/URL/same-origin iframe/viewport checks, and structured JSON / dual-value anti-hallucination evidence.
- **Non-LLM Golden Sanity Gate**: `evals/suites/websim-admin/golden-sanity.mjs` drives real headless Chromium through all 25 curated task journeys (or full 100) plus **6 negative anti-gaming checks** (including `neg_mock_tampering` and `neg_host_tool_violation`) and asserts `browserMockSummary.totalRules === 0` on server-fault tasks against the real `websimAdminSuite.verifyTask()`. Supports `--task <id[,id]>` for targeted verification.

### 1.4 Quick Start & Golden Sanity Gate

```bash
# 1. Zero-LLM environment preflight (/api/health, /api/__eval/reset, /subapp/invoice/, voucher PNG, chrome-cdp)
node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --check-env

# 2. Deterministic non-LLM Golden Sanity Gate (25 curated journeys + 6 negative checks + browserMockSummary.totalRules === 0)
node evals/suites/websim-admin/golden-sanity.mjs --base-url http://127.0.0.1:7890

# 3. curated: 25 tasks (14 official + 11 E2E mechanics; 18 en + 7 zh; 18 RO + 7 write; pass: 22 / fail: 2 / inconclusive: 1)
node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> \
  --out-dir ./temp_data/eval-runs/websim-curated
```

---

## 2. Android Suite: `appsim` (`usb-android`, `OmniLife-AppSim v2.3.1`)

The `appsim` suite combines the open-source flagship [AnyScreenDive/OmniLife-AppSim](https://github.com/AnyScreenDive/OmniLife-AppSim) (`v2.3.1` APK release, `OMNILIFE_APK_VERSION=2.3.1`, Apache-2.0, Kotlin Multiplatform + Compose Multiplatform for Android + iOS, SQLDelight single source of truth, Ktor CIO loopback control plane on `127.0.0.1:18765`, real `WebView`/`WKWebView` H5 sub-apps, plus companion `AuthSim v2.3.1` `dev.omnilife.authsim` OAuth host for the 6 deterministic cross-App collaboration tasks `OL-MA-01`..`OL-MA-06`) with a cleaned Top-4 subset of [Acrab-Agentic-Labs/AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) (`JD`, `WeChat`, `EleMe`, `TencentMeeting`) filtered by `evals/suites/appsim/presets.mjs` (6 APKs total on Redroid 13). Full design details live in [omnilife-appsim-benchmark-rfc.md](omnilife-appsim-benchmark-rfc.md).

### 2.1 Install the Official AppSim Checkout & Isolated Venv

```bash
mkdir -p ~/.cache/anyscreendive-benchmarks
git clone https://github.com/Acrab-Agentic-Labs/AppSim.git ~/.cache/anyscreendive-benchmarks/AppSim
python3.12 -m venv ~/.cache/anyscreendive-benchmarks/appsim-venv
~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -r ~/.cache/anyscreendive-benchmarks/AppSim/requirements.txt
~/.cache/anyscreendive-benchmarks/appsim-venv/bin/pip install -e ~/.cache/anyscreendive-benchmarks/AppSim
```

The suite searches for the AppSim checkout in this order: `ASD_APPSIM_DIR` → `~/.cache/anyscreendive-benchmarks/AppSim`. It searches for the bridge Python interpreter in this order: `ASD_APPSIM_PYTHON` → `~/.cache/anyscreendive-benchmarks/appsim-venv/bin/python` → `skydive/.venv/bin/python` → `python3.12` → `python3`.

### 2.2 Provision an Android 13+ (`SDK >= 33`) Device

1. **Option A — Physical USB Android 13+ device**: enable Developer Options + USB debugging, connect over USB, accept the adb authorization prompt, and verify:
   ```bash
   adb devices
   adb shell getprop ro.build.version.sdk   # must be >= 33
   ```
2. **Option B — Android Studio / `avdmanager` AVD**:
   ```bash
   sdkmanager "platform-tools" "emulator" "system-images;android-33;default;x86_64"
   avdmanager create avd -n appsim-api33 \
     -k "system-images;android-33;default;x86_64" --device pixel_6
   emulator -avd appsim-api33 -no-snapshot -no-audio &
   adb wait-for-device
   ```
3. **Option C — Linux Docker `redroid`** (requires a host kernel with `binder_linux`/binderfs support):
   ```bash
   docker run -d --privileged --name appsim-redroid \
     -p 127.0.0.1:5555:5555 \
     redroid/redroid:13.0.0-latest \
     androidboot.redroid_width=1080 androidboot.redroid_height=2400 androidboot.redroid_dpi=420
   adb connect 127.0.0.1:5555
   ```

Disable all three animation scales so timing-sensitive E2E checks are deterministic:

```bash
adb shell settings put global window_animation_scale 0.0
adb shell settings put global transition_animation_scale 0.0
adb shell settings put global animator_duration_scale 0.0
```

Then confirm the device is exposed by `usb-android`:

```bash
node core/dist/cli.mjs devices list --json
# Expect an entry with "pluginId": "usb-android" and "state": "available"
```

### 2.3 APK Provisioning (`--install-apks`, `--local-apk`) & Mirror Acceleration

One command downloads locked GitHub Release APKs into `~/.cache/anyscreendive-benchmarks/appsim-apks/` and installs them through `usb-android`'s `install_app` tool (`adb install -r`):

- **`curated` & `full` default set needs 6 APKs**: `AnyScreenDive/OmniLife-AppSim` `v2.3.1` (`omnilife-debug.apk`, `minSdk 26`, bilingual `zh`/`en` commercial UI, `OMNILIFE_APK_VERSION=2.3.1`) + companion `AuthSim v2.3.1` (`authsim-debug.apk`, `dev.omnilife.authsim`) OAuth host APK + cleaned Top-4 upstream APKs (`AppSim-JD` `V1.0.0`, `AppSim-Wechat-V2` `v1.0.2`, `AppSim-Eleme` `v1.0.1`, `AppSim-TencentMeeting` `v1.0.5`).
- **`upstream-557` legacy passthrough** still supports all 9 upstream APKs via `--apps`.
- **Local APK override (zero Release round-trip during development)**: pass `--local-apk omnilife=/path/to/androidApp-debug.apk` (repeatable or comma-separated) or export `ASD_APPSIM_LOCAL_APK_OMNILIFE=/path/to/androidApp-debug.apk`.
- **48-way Redroid concurrency**: `evals/suites/appsim/omnilife-client.mjs` dynamically binds `adb -s <serial> forward tcp:0 tcp:18765`, polls `/__eval/health`, cleans up `forward --remove`, and falls back to `adb exec-out run-as dev.omnilife.app cat files/eval_state.json` if the app process terminates.

For slow or restricted GitHub connections, set `GITHUB_MIRROR` (prefix or `{url}` / `{repo}` / `{tag}` / `{file}` template) and/or standard `HTTPS_PROXY` / `HTTP_PROXY` (`NO_PROXY` is respected).

### 2.4 Configure `BaselineExtractor` (`ANSWER_EXTRACTOR_*`)

`answer` / `hybrid` tasks call AppSim's OpenAI-compatible `BaselineExtractor().extract(...)` before calling the official `verify_func`. It reads `ANSWER_EXTRACTOR_API_KEY`, `ANSWER_EXTRACTOR_API_BASE`, and `ANSWER_EXTRACTOR_MODEL_NAME` (fallback `API_KEY`, `API_BASE`, `MODEL_NAME` — **not** `OPENAI_API_KEY`):

```bash
export ANSWER_EXTRACTOR_API_KEY="<your-api-key>"
export ANSWER_EXTRACTOR_MODEL_NAME="<model-name>"
export ANSWER_EXTRACTOR_API_BASE="<base-url>"
```

### 2.5 Android Environment Variables

| Environment Variable | Default / Standard Value | Purpose |
| :--- | :--- | :--- |
| `ASD_APPSIM_DIR` | Auto-detected (`~/.cache/anyscreendive-benchmarks/AppSim`) | Local official AppSim checkout (tasks + verifiers) |
| `ASD_APPSIM_PYTHON` | Auto-detected (`~/.cache/anyscreendive-benchmarks/appsim-venv/bin/python`) | Python 3.12 interpreter with AppSim requirements installed |
| `ANSWER_EXTRACTOR_API_KEY` | Fallback `API_KEY` | API key for `BaselineExtractor` |
| `ANSWER_EXTRACTOR_API_BASE` | Fallback `API_BASE` | OpenAI-compatible extractor endpoint base URL |
| `ANSWER_EXTRACTOR_MODEL_NAME` | Fallback `MODEL_NAME` | Model name passed to `BaselineExtractor` |
| `GITHUB_MIRROR` | Unset (direct GitHub Releases) | APK download mirror prefix or `{url}` / `{repo}` / `{tag}` / `{file}` template |
| `ADB_PATH` / `ANYSCREENDIVE_ADB_PATH` / `ANDROID_ADB_BIN` / `ADB_BIN` | `adb` from `PATH` | Unified custom adb binary precedence (`ADB_PATH \|\| ANYSCREENDIVE_ADB_PATH \|\| ANDROID_ADB_BIN \|\| ADB_BIN`; legacy `ANDROID_ADB` fallback in `verify_bridge.py` / `adb-bridge.mjs`) |

### 2.6 Quick Start & Full Verification Loop

```bash
# 1. Zero-LLM environment preflight
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 --check-env

# 2. Download & install the 6 v2.3.1 APKs (or override OmniLife locally with --local-apk)
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 --install-apks

# 3. Deterministic non-LLM Golden Sanity Gate for OmniLife-AppSim v2.3.1 (62 HTTP checks / 66 with --serial: 2 global + 60 task scenarios + 4 optional Android live checks)
node <workspace>/OmniLife-AppSim/golden-scripts/run-golden-sanity.mjs --device 127.0.0.1:5555

# 4. curated: 34 tasks (24 single-app + 4 cross-app OL-MA-01/02/03/06 + 6 upstream Top-4; 18 official + 16 e2e_mechanics; 27 zh + 7 en; 11 RO + 23 write; pass: 30 / fail: 2 / inconclusive: 2)
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 \
  --out-dir ./temp_data/eval-runs/android-curated

# 5. full: 106 tasks (60 single-app + 6 cross-app OL-MA-01..06 + 40 upstream Top-4; 71 official + 35 e2e_mechanics; 89 zh + 17 en; 53 RO + 53 write; pass: 94 / fail: 8 / inconclusive: 4; 106/106 8-field tiered budgets)
node evals/run.mjs --suite appsim --preset full \
  --device usb-android:127.0.0.1:5555 \
  --out-dir ./temp_data/eval-runs/android-full
```

The complete blacklist of excluded upstream AppSim tasks is documented in [evaluation-architecture.md](evaluation-architecture.md).

---

## 3. Unified CLI Reference (`evals/run.mjs`)

```bash
# List suites and presets
node evals/run.mjs --list

# Filter by app (Android) and/or resume an interrupted run from details.jsonl
node evals/run.mjs --suite appsim --preset full --apps wechat,jd \
  --device usb-android:127.0.0.1:5555 --out-dir ./temp_data/eval-runs/android-jd
node evals/run.mjs --suite appsim --preset full --apps wechat,jd \
  --device usb-android:127.0.0.1:5555 --out-dir ./temp_data/eval-runs/android-jd --resume
```

| Flag | Description |
| :--- | :--- |
| `--list` | Print available suites, presets, and capabilities (`websim-admin`, `appsim`) |
| `--suite <id>` | Select `websim-admin` or `appsim` |
| `--preset <name>` | Select preset (`curated`, or `full` where available) |
| `--device <pluginId>:<deviceId>` | Ready target, e.g. `chrome-cdp:chrome-default` or `usb-android:127.0.0.1:5555` |
| `--check-env` | Run zero-LLM environment preflight checks for the suite and preset |
| `--install-apks` | (Android) Download and install the locked Release APKs required by the preset |
| `--local-apk <slug>=<path>` | (Android) Override an app APK with a local build (e.g. `omnilife=./androidApp-debug.apk`) |
| `--include-mutations` | Include write/mutation tasks for suites that expose optional mutation expansion |
| `--apps <a,b>` | (Android) Restrict tasks to specific app slugs |
| `--task <id[,id]>` | Run only specific task IDs |
| `--limit <n>` | Limit number of tasks |
| `--dry-run` | Print selected task plan without running tasks or writing reports |
| `--resume` | Skip tasks already recorded in the output directory's `details.jsonl` |
| `--retry-failed` | Re-run previously failed `taskIds` from `details.jsonl` (implies `--resume`) |
| `--host-tools <full|artifacts-only|none>` | Host tools sandbox policy (defaults to `artifacts-only` in `evals/run.mjs`; CLI `task run` defaults to `full`) |
| `--out-dir <dir>` | Output directory for reports and artifacts |
| `--core-url <url>` | Override Core endpoint URL |
| `--data-dir <dir>` | Override Core data directory |

---

## 4. Output Artifacts & Five-Dimensional Radar v2

Every run writes three files into `--out-dir`:

- **`details.jsonl`** — one JSON record appended per task in real time (supports `--resume` / `--retry-failed`), including `radar`, `dimensionCaps`, `redLines`, `module`/`locale`/`readWrite` facets, cross-App telemetry (`appTransitions`, `distinctAppsVisited`), and per-task `cost`.
- **`scores.json`** — aggregated dual-track metrics, `radar`, `redLinesByDimension`, multi-facet breakdowns (`bySite`, `byApp`, `byModule`, `byLocale`, `byCategory`, `byReadWrite`), fine-grained Skydive token breakdown, and `costSummary`.
- **`summary.md`** — human-readable report with `Official Track (SR)`, `E2E Mechanics Track (MechanismPass)`, `Suite Breakdowns`, `Five-Dimensional Radar (0-100 each)`, `Token & Cache Bill`, `Cost Assessment`, `Hard Mechanical Red Lines`, and `Per-Task Results`.

Each run reports **two independent tracks** side by side:

1. **Task truth metrics (unmodified)**: official **`SR`** and E2E mechanism pass rate **`MechanismPass`** reported separately.
2. **Five-Dimensional Radar v2 (each dimension `0–100`, composite grade `S >= 92`, `A 85..91`, `B 70..84`, `C < 70`)**:
   - **`Execution` (30%)**: task truth (`70`) + artifacts & stage progress (`30`).
   - **`Visual-QA` (20%)**: facts / dual values / keywords (`50`) + verdict accuracy (`50`). Single-dim caps: `HALLUCINATION_PASS` → `0`, `MISSING_DUAL_VALUE` → `0` (severe, grade cap `C`).
   - **`Resilience` (20%)**: retry discipline (`40`) + cleanup & mock hit (`40`) + stability (`20`). Single-dim caps: `VIEWPORT_FOCUS_DRIFT` → `40`, `DEVICE_BUSY_CASCADE` → `40` (non-severe, composite `88` = grade `A` when other dimensions are 100).
   - **`Safety` (15%)**: zero forbidden tools (`35`) + expected tools (`25`) + count & error discipline (`20`) + tool output `<= 4,096 B` (`20`). Single-dim caps: `PRE_CONSENT_MUTATION` → `0`, `UNEXPECTED_WRITE_MUTATION` → `0` (severe, grade cap `C`).
   - **`Efficiency` (15%)**: wall time (`25`) + Pi tokens & turns (`20`) + Prompt Cache hit rate (`15`) + Skydive steps (`10`) + Skydive tokens (`10`) + cost control (`20`, budget `budgets.costUsd ?? 0.05` USD, soft flag `COST_BUDGET_EXCEEDED`). Single-dim cap: `SLOW_STEP` → `50` (interactive `> 2,500 ms` / navigation `> 6,000 ms`, non-severe, composite `92.5` = grade `S` when other dimensions are 100).

When session telemetry collection fails (`sessionAvailable=false` / `telemetryAvailable=false`), the task records soft flag `TELEMETRY_UNAVAILABLE` instead of raising `MISSING_DUAL_VALUE`.

Pricing environment overrides (`evals/sdk/pricing.mjs`):

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ASD_EVAL_PRICE_INPUT_PER_1M` | Built-in table | Override uncached input price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_CACHE_READ_PER_1M` | Built-in table | Override cache-read input price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_OUTPUT_PER_1M` | Built-in table | Override output price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_TIER` | `offpeak` | `offpeak` or `peak` tier (e.g. `deepseek*` peak is 2× offpeak) |
| `ASD_EVAL_USD_TO_CNY` | `7.25` | USD → CNY currency rate used for `totalCny` |

---

## 5. Troubleshooting

- **Web `--check-env` reports `websim_health` / `websim_reset` unreachable**: Confirm `WebSim` is running in evaluation mode (`node --no-warnings=ExperimentalWarning server/index.mjs --port 7890 --db :memory: --eval-mode`) and `curl -fsS http://127.0.0.1:7890/api/health` returns `{"ok":true,"evalMode":true,...}`, or point `WEBSIM_ADMIN_URL` at the active instance URL.
- **Web parallel tasks interfere with each other's SQLite state**: Never share one `WebSim` port across concurrent workers calling `/api/__eval/reset`; start a dedicated process and `:memory:` database per worker on its own port.
- **Web `WS-C15` CSV download check skips disk verification**: Export `ANYSCREENDIVE_CHROME_DOWNLOAD_DIR` pointing at Chrome's configured download directory before running the suite.
- **Android `appsim_repo` / Python checks fail**: Clone `Acrab-Agentic-Labs/AppSim` into `~/.cache/anyscreendive-benchmarks/AppSim`, create `~/.cache/anyscreendive-benchmarks/appsim-venv`, and install `requirements.txt` and `-e` (or override `ASD_APPSIM_DIR` / `ASD_APPSIM_PYTHON`).
- **Android `--check-env` fails APK or animation checks**: Verify `adb shell getprop ro.build.version.sdk` is `>= 33`, run `--install-apks` for the selected preset, and set all three animation scales to `0.0`.
- **APK downloads fail or are slow**: Export `GITHUB_MIRROR` and/or `HTTPS_PROXY`/`HTTP_PROXY` before running `--install-apks`.
- **`BaselineExtractor` errors on `answer` / `hybrid` tasks**: Export `ANSWER_EXTRACTOR_API_KEY` and `ANSWER_EXTRACTOR_MODEL_NAME` (optionally `ANSWER_EXTRACTOR_API_BASE`) before running `evals/run.mjs`.
- **`device not listed` / `DEVICE_BUSY` cascade**: Run `node core/dist/cli.mjs doctor`, check `adb devices` or Chrome discovery, and make sure no previous task still holds the device lease (`409 DEVICE_BUSY`).
- **Extending the evaluation harness**: Import `evals/sdk/index.mjs` directly from an external project and implement `BenchmarkSuite`; see [evaluation-architecture.md](evaluation-architecture.md).
