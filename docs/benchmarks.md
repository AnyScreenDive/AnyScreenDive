# Benchmark Integration Guide

AnyScreenDive ships a unified, zero-build evaluation harness (`evals/`) that drives real applications strictly through its public CLI and Open Screen Protocol (OSP v1) tools, with no self-built mock pages and no LLM-as-a-judge for official task success.

The harness exposes **2 suites × 2 presets**:

| Suite | Upstream Project | Target Plugin | `curated` (18 tasks) | `full` (100 tasks) |
| :--- | :--- | :--- | :--- | :--- |
| **`webarena-shopping-admin`** | [ServiceNow/webarena-verified](https://github.com/ServiceNow/webarena-verified) (`Shopping Admin`) | `chrome-cdp` | 12 official tasks + 6 E2E mechanism tasks | 100 read-only/navigation/negative tasks (`--include-mutations` expands to 174) |
| **`appsim`** | [Acrab-Agentic-Labs/AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) (upstream repo with blacklist filtering) | `usb-android` | 12 official tasks (4 APKs) + 6 E2E mechanism tasks | 100 official tasks across 9 APKs |

- **`curated`** — daily regression preset, 18 tasks, ~15–20 minutes per run.
- **`full`** — broad generalization preset, 100 tasks per platform.
- All tasks and reports are orchestrated by the pure ESM SDK in `evals/sdk/`. See [evaluation-architecture.md](evaluation-architecture.md) for the complete architecture, SDK interfaces (`BenchmarkSuite` / `AnswerPolicy` / `PrepareContext` / `VerifyResult`), exact task lists, and scoring rules.
- Both suites are reproducible from a brand-new machine using only the commands in this document. The harness clones/consumes the official upstream repositories directly; AppSim task blacklist filtering is implemented inside the harness (`evals/suites/appsim/presets.mjs`), so users always clone the official `Acrab-Agentic-Labs/AppSim` repo without any fork.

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

### 2. Benchmark Cache & Runtime Requirements

Heavy external assets stay outside the Git repository in `~/.cache/anyscreendive-benchmarks/` by default:

| Asset | Standard Location | Override |
| :--- | :--- | :--- |
| Official Web evaluator venv | `~/.cache/anyscreendive-benchmarks/wav-venv` | `ASD_WAV_PYTHON` |
| Official `AppSim` checkout | `~/.cache/anyscreendive-benchmarks/AppSim` | `ASD_APPSIM_DIR` |
| AppSim Python venv | `~/.cache/anyscreendive-benchmarks/appsim-venv` | `ASD_APPSIM_PYTHON` |
| Downloaded AppSim APKs | `~/.cache/anyscreendive-benchmarks/appsim-apks` | SDK `cacheDir` option |
| Shopping Admin baseline SQL | `~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql` | Referenced inside `WA_DB_RESET_CMD` |

Requirements per platform:

- **Web (`webarena-shopping-admin`)**: Node.js `>= 24`, Python `>= 3.12`, Docker, and a `chrome-cdp` device.
- **Android (`appsim`)**: Node.js `>= 24`, Python `>= 3.12`, `adb`, an Android device/emulator running **SDK >= 33** (Android 13/14/15), and a `usb-android` device.

### 3. CLI Exit Code Contract

The SDK drives `anyscreendive task run --json` and relies on the standard exit codes:

| Exit Code | Meaning | Harness Action |
| :---: | :--- | :--- |
| `0` | Task completed | Parse `assistantText` / `summary` / `sessionId`, then run the suite verifier |
| `1` | Runtime or task failure | Record failure and inspect `sessions show <SESSION_ID> --json --no-media` (auto-falls back to `--json` on older CLI builds) |
| `2` | Invalid CLI usage | Fix runner flags |
| `3` | `needs_input` (human-in-the-loop pause) | Read `sessionId` and `pendingQuestion`, verify zero pre-consent mutation, then resume with `--session-id <ID> --answer <ANSWER>` |

The SDK requests lightweight session telemetry via `sessions show <id> --json --no-media` and parses it strictly. Parse/availability failures are never silently collapsed to zeros: `details.jsonl` records `sessionError` / `telemetryError` / `sessionAvailable` / `telemetryAvailable` / `sessionSource`, the console prints a `TELEMETRY_WARNING`, and local `<dataDir>/pi-sessions/<sessionId>.ui.json` or `.jsonl.ref` artifacts are used as a read-only fallback when available.

---

## 1. Web Suite: `webarena-shopping-admin` (`chrome-cdp`)

The suite runs against a self-hosted Magento 2 admin backend shipped as a single Docker image, and scores every official task with the upstream offline Python evaluator (100% deterministic, no LLM judge, works with outbound network disabled).

### 1.1 Create & Install the Official Evaluator Environment

```bash
python3.12 -m venv ~/.cache/anyscreendive-benchmarks/wav-venv
~/.cache/anyscreendive-benchmarks/wav-venv/bin/pip install webarena-verified
```

The suite searches for a working evaluator interpreter in this order: `ASD_WAV_PYTHON` → `~/.cache/anyscreendive-benchmarks/wav-venv/bin/python` → `skydive/.venv/bin/python` → `python3.12` → `python3`. `--check-env` reports the exact install command if `webarena_verified` is missing.

### 1.2 Start the Shopping Admin Container

```bash
docker pull am1n3e/webarena-verified-shopping_admin:latest
docker run -d --name webarena-shopping-admin \
  -p 127.0.0.1:7780:80 \
  -p 127.0.0.1:7781:8877 \
  am1n3e/webarena-verified-shopping_admin:latest
```

The image is ~2.9 GB and uses ~1.1 GiB idle memory. After container start, `env-ctrl-init` takes roughly **21 seconds** (≈21.6s measured) to finish bootstrapping. Wait until:

```bash
curl -fsS http://127.0.0.1:7781/status
```

returns healthy and `http://127.0.0.1:7780/admin` no longer redirects to `localhost:51061`. The suite's `--check-env` performs this readiness check for you and consumes zero LLM tokens.

Then ensure a `chrome-cdp` device is attached and record its ID:

```bash
node core/dist/cli.mjs devices list --json
# Expect an entry with "pluginId": "chrome-cdp" and "state": "available"
```

### 1.3 Baseline MySQL Snapshot & Write-Task Reset

Once `http://127.0.0.1:7781/status` is healthy and **before running any write task**, save the clean baseline snapshot:

```bash
mkdir -p ~/.cache/anyscreendive-benchmarks && docker exec webarena-shopping-admin mysqldump --single-transaction --routines --triggers -u magentouser -pMyPassword magentodb > ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql
```

The container database is `magentodb` with user `magentouser` and password `MyPassword`. For any run containing write tasks (`curated` or `--include-mutations`), export the idempotent reset command; the suite executes it in `prepareTask`/`cleanup` for every `hasWriteAction` task:

```bash
export WA_DB_RESET_CMD='docker exec -i webarena-shopping-admin mysql -u magentouser -pMyPassword magentodb < ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql && docker exec webarena-shopping-admin /var/www/magento2/bin/magento cache:flush'
```

The default 100-task read-only `full` preset never mutates the database and does not require `WA_DB_RESET_CMD`. If the baseline snapshot was accidentally taken after mutations already polluted the DB, rebuild the container (`docker rm -f webarena-shopping-admin` and re-run 1.2) and take a fresh snapshot.

### 1.4 Web Environment Variables

| Environment Variable | Default / Standard Value | Purpose |
| :--- | :--- | :--- |
| `ASD_WAV_PYTHON` | Auto-detected (`~/.cache/anyscreendive-benchmarks/wav-venv/bin/python` first) | Python 3.12 interpreter with official `webarena-verified` installed |
| `WA_SHOPPING_ADMIN_URL` | `http://localhost:7780/admin` | Magento admin URL used for auto-login and official task evaluation |
| `WA_SHOPPING_ADMIN_CTRL_URL` | `http://127.0.0.1:7781` | `env-ctrl` control endpoint (`/status` readiness check) |
| `WA_DB_RESET_CMD` | Unset (required for write tasks) | Shell command restoring `shopping_admin_baseline.sql` and flushing Magento cache |
| `WA_DB_RESET_TIMEOUT_MS` | `180000` | Timeout for each `WA_DB_RESET_CMD` invocation |
| `WA_HAR_DIR` | `<core dataDir>/eval-har` (or OS temp dir) | Directory where per-task HAR files are written |

### 1.5 How the Suite Talks to the Target

- **Auto-login header & per-task session prewarm**: `prepareTask` resets the active tab to `about:blank`, mints a fresh admin session with one header-authenticated `GET /admin` (`X-M2-Admin-Auto-Login: admin:admin1234`) from Node, clears stale browser cookies and injects the final `admin` session cookie through `chrome-cdp`'s native `set_cookies` tool (`clear: true`), then installs the auto-login header via `set_headers` as a fallback. This lands directly in the admin backend without a login-page flow and keeps concurrent tasks (for example 5 parallel Web tasks) isolated.
  - **Why prewarming is required**: Magento's `Magento\Framework\Session\SessionManager::regenerateId()` calls `session_regenerate_id()` without deleting the old session, leaving an orphan session file that contains `admin.user` but no `admin_session_info_id`. If a concurrent browser request still carries that stale cookie, `Magento\Backend\App\Action\Plugin\Authentication` → `Magento\Security\Model\AdminSessionsManager::getCurrentSession()` sees the missing `admin_session_info_id`, creates a new session row, and calls `logoutOtherUserSessions()`. That method ignores `admin/security/admin_account_sharing` and marks every other active session `LOGGED_OUT_MANUALLY` (`status=3`), producing the red banner `Your current session is terminated by another user of this account.` and a 302 to `/admin/<section>/auth/login/ 404`. One kicked browser then re-logs in with concurrent stale-cookie requests, cascading across all parallel tasks.
  - **Container config**: the official `am1n3e/webarena-verified-shopping_admin:latest` image already ships `admin/security/admin_account_sharing=1` (plus `admin/security/use_form_key=0` and `admin/security/session_lifetime=360000`), so concurrent logins from different browsers do not terminate each other. Note that this setting only disables login-time termination inside `processLogin()`; it does **not** guard the stale-cookie `getCurrentSession()` → `logoutOtherUserSessions()` path, which is why the suite always clears stale cookies and injects a freshly minted session instead of relying on the config flag alone. `--check-env` now includes an `admin_concurrent_sessions` probe that opens two independent auto-login sessions and verifies both dashboard sessions stay active.
- **Lean HAR recording**: `evals/suites/webarena-shopping-admin/har-recorder.mjs` subscribes to CDP `Network.requestWillBeSent` / `Network.responseReceived` **plus `Network.requestWillBeSentExtraInfo` / `Network.responseReceivedExtraInfo`** through Core's existing Chrome DevTools Proxy and writes a standard HAR. ExtraInfo headers are cached per `requestId` (CDP may deliver them before or after the base event), merged case-insensitively with ExtraInfo priority, and HTTP/2 pseudo-headers (`:authority`, `:path`, ...) are filtered out; response headers from both events are merged as well. This preserves real `Accept` / `Sec-Fetch-*` navigation headers required by `webarena_verified`'s `NetworkEventEvaluator`. Source auditing confirmed all 184 upstream tasks only need full untruncated `request.url`, `method`, `headers[]`, `postData` (66 tasks), and `response.status` including `302` redirects (72 tasks) — never `response.body`. No changes to production `chrome-cdp` logging are required.
- **Read-only `full` preset**: `env-ctrl` (port 7781) only exposes `/init /start /stop /restart /status` and has **no `/reset` endpoint**. The default `full` preset therefore selects **100 pure read-only/navigation/negative tasks** from the 103 audited clean read-only tasks, so tasks run back-to-back with zero database mutations and no container restarts.
- **Mutation reset**: Tasks that perform writes (`curated` write tasks or any write task enabled via `--include-mutations`) are made 100% idempotent by restoring the MySQL snapshot via `WA_DB_RESET_CMD` inside the container during `prepareTask` / `cleanup`.
- **Excluded upstream bad tasks**: Source auditing removed **8 known broken upstream tasks** plus 2 cross-map tasks from every preset: `423` (wrong GET/post_data), `547–550` (JSONPath nested-list failure), `699–700` (single-element list normalization error), `203` (prompt `purchase_date` contradicts schema `date`), and `759/760` (cross-site map tasks). The remaining 174 tasks are clean and usable.

### 1.6 Quick Start

```bash
# Zero-LLM environment preflight (container readiness + chrome-cdp target + evaluator venv)
node evals/run.mjs --suite webarena-shopping-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --check-env

# curated: 18 tasks (12 official + 6 E2E mechanics), ~15–20 min
# (export WA_DB_RESET_CMD first so write tasks are idempotent)
node evals/run.mjs --suite webarena-shopping-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> \
  --out-dir ./temp_data/eval-runs/web-curated

# full: 100 read-only tasks
node evals/run.mjs --suite webarena-shopping-admin --preset full \
  --device chrome-cdp:<CHROME_DEVICE_ID> \
  --out-dir ./temp_data/eval-runs/web-full

# full + 71 safe mutation tasks = 174 tasks (with MySQL snapshot reset per write task)
node evals/run.mjs --suite webarena-shopping-admin --preset full --include-mutations \
  --device chrome-cdp:<CHROME_DEVICE_ID> \
  --out-dir ./temp_data/eval-runs/web-full-174
```

---

## 2. Android Suite: `appsim` (`usb-android`)

The `appsim` suite targets the official [Acrab-Agentic-Labs/AppSim](https://github.com/Acrab-Agentic-Labs/AppSim) repository (upstream repo with blacklist filtering applied inside the harness), which provides offline, deterministic simulated Android apps with upstream ground-truth task verifiers.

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
   (Android Studio's Device Manager can create the equivalent API 33 AVD interactively.)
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

(Use `adb -s <serial>` when multiple devices/emulators are connected.) Then confirm the device is exposed by `usb-android`:

```bash
node core/dist/cli.mjs devices list --json
# Expect an entry with "pluginId": "usb-android" and "state": "available"
```

### 2.3 APK Provisioning (`--install-apks`) & Mirror Acceleration

One command downloads locked GitHub Release APKs into `~/.cache/anyscreendive-benchmarks/appsim-apks/` and installs them through `usb-android`'s `install_app` tool (`adb install -r`); no source compilation is needed:

- **`curated` needs only 4 APKs (~359 MB)**: `AppSim-Wechat-V2` `v1.0.2`, `AppSim-Ctrip` `v1.0.1`, `AppSim-JD` `V1.0.0`, `AppSim-Eleme` `v1.0.1`.
- **`full` needs 9 APKs (~825 MB)**: the 4 above plus `RedNote` `v1.0.0`, `BiliBili` `v1.0.0`, `Amap` `v1.0.0`, `NetEaseCloudMusic` `v1.0.3`, `TencentMeeting` `v1.0.5`.

For slow or restricted GitHub connections, set `GITHUB_MIRROR` (prefix mode or template mode) and/or standard `HTTPS_PROXY` / `HTTP_PROXY` (`NO_PROXY` is respected):

```bash
# Prefix mode: downloads become <mirror>/<original-github-url>
export GITHUB_MIRROR="https://your-github-mirror.example"

# Template mode: supports {url}, {repo}, {tag}, {file}
export GITHUB_MIRROR="https://your-github-mirror.example/?url={url}"

# Or use a standard HTTP proxy
export HTTPS_PROXY="http://127.0.0.1:7890"
export NO_PROXY="127.0.0.1,localhost"
```

### 2.4 Configure `BaselineExtractor` (`ANSWER_EXTRACTOR_*`)

`answer` / `hybrid` tasks call AppSim's OpenAI-compatible `BaselineExtractor().extract(...)` to fill `extracted_answer` before calling the official `verify_func`. Upstream `baseline_extractor.py` reads `ANSWER_EXTRACTOR_API_KEY`, `ANSWER_EXTRACTOR_API_BASE`, and `ANSWER_EXTRACTOR_MODEL_NAME`, falling back to `API_KEY`, `API_BASE`, and `MODEL_NAME` — **it does not read `OPENAI_API_KEY`**. Export the variables in the same shell/environment where `evals/run.mjs` executes:

```bash
export ANSWER_EXTRACTOR_API_KEY="<your-api-key>"
export ANSWER_EXTRACTOR_MODEL_NAME="<model-name>"
# Optional: custom OpenAI-compatible gateway base URL
export ANSWER_EXTRACTOR_API_BASE="<base-url>"
```

If no extractor key/model is configured, those tasks fail loudly with an explicit error that prints the exact `export` hint instead of silently scoring `False`.

### 2.5 Android Environment Variables

| Environment Variable | Default / Standard Value | Purpose |
| :--- | :--- | :--- |
| `ASD_APPSIM_DIR` | Auto-detected (`~/.cache/anyscreendive-benchmarks/AppSim`) | Local official AppSim checkout (tasks + verifiers) |
| `ASD_APPSIM_PYTHON` | Auto-detected (`~/.cache/anyscreendive-benchmarks/appsim-venv/bin/python`) | Python 3.12 interpreter with AppSim requirements installed |
| `ANSWER_EXTRACTOR_API_KEY` | Fallback `API_KEY` | API key for `BaselineExtractor` |
| `ANSWER_EXTRACTOR_API_BASE` | Fallback `API_BASE` | OpenAI-compatible extractor endpoint base URL |
| `ANSWER_EXTRACTOR_MODEL_NAME` | Fallback `MODEL_NAME` | Model name passed to `BaselineExtractor` |
| `GITHUB_MIRROR` | Unset (direct GitHub Releases) | APK download mirror prefix or `{url}` / `{repo}` / `{tag}` / `{file}` template |
| `ADB_BIN` / `ANDROID_ADB` | `adb` from `PATH` | Custom adb binary path |

### 2.6 How the Suite Talks to the Target

- **Per-task reset**: `prepareTask` runs upstream `run_app_with_clear_data` and additionally executes **`adb logcat -c`** to clear stale logcat residue.
- **Official verification**: `verifyTask` invokes AppSim's official `verify_func`; state tasks read sandbox ground truth through `adb exec-out run-as <pkg> cat files/...`, which works on non-root devices.
- **Excluded upstream bad tasks**: Source-level auditing identified and blacklisted ~40 faulty A-class tasks (for example 14 Gaode tasks that only accept `device_id` and always raise `TypeError`, 11 Bilibili tasks that rely on uncleared logcat or hardcoded video IDs, plus defective JD / RedNote / Music / TencentMeeting tasks). WeChat `#1` (`eval_1.py` hardcodes nonexistent `user_9_12`) and WeChat `#6` (`eval_6.py` hardcodes nonexistent `user_9_10`/`user_9_11`) are also excluded; WeChat `#2`'s upstream prompt says「工作群」while the APK's `group_2` is actually「工作讨论组」, so `curated` uses clean WeChat `#11` instead and `APP-E2E-06` overrides the prompt to the exact APK group name「工作讨论组」while retaining `eval_2.py`'s `group_2` message check. None of the blacklisted tasks appear in `curated` or `full`. The full blacklist is documented in [evaluation-architecture.md](evaluation-architecture.md).

### 2.7 Quick Start & Full Verification Loop

```bash
# 1. Zero-LLM environment preflight (SDK >= 33, animations, APKs, AppSim repo, venv, extractor)
#    Expected to fail APK checks on a brand-new device until step 2 installs APKs.
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 --check-env

# 2. Download the 4 curated APKs from locked Releases and install them
#    (set GITHUB_MIRROR / HTTPS_PROXY beforehand if GitHub is slow)
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 --install-apks

# 3. Re-run preflight until ok=true (APK debuggable + animation scales + SDK + deps)
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 --check-env

# 4. curated: 18 tasks (12 official + 6 E2E mechanics) on 4 APKs, ~15–20 min
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:127.0.0.1:5555 \
  --out-dir ./temp_data/eval-runs/android-curated

# Download all 9 APKs and run full: 100 official tasks across 9 APKs
node evals/run.mjs --suite appsim --preset full \
  --device usb-android:127.0.0.1:5555 --install-apks
node evals/run.mjs --suite appsim --preset full \
  --device usb-android:127.0.0.1:5555 \
  --out-dir ./temp_data/eval-runs/android-full
```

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
| `--list` | Print available suites, presets, and task counts |
| `--suite <id>` | Select `webarena-shopping-admin` or `appsim` |
| `--preset <curated\|full>` | Select the 18-task curated preset or 100-task full preset |
| `--device <pluginId>:<deviceId>` | Ready target, e.g. `chrome-cdp:chrome-default` or `usb-android:127.0.0.1:5555` |
| `--check-env` | Run zero-LLM environment preflight checks for the suite and preset |
| `--install-apks` | (Android) Download and install the locked Release APKs required by the preset |
| `--include-mutations` | (Web) Include the 71 safe write tasks to expand `full` from 100 to 174 tasks |
| `--apps <a,b>` | (Android) Restrict tasks to specific app slugs |
| `--resume` | Skip tasks already recorded as completed in the output directory's `details.jsonl` |
| `--retry-failed` | With `--resume`, re-run previously failed tasks instead of skipping them |
| `--out-dir <dir>` | Output directory for reports and artifacts |

---

## 4. Output Artifacts & Dual-Track Metrics

Every run writes three files into `--out-dir`:

- **`details.jsonl`** — one JSON record appended per task in real time (supports `--resume` after interruption), including the per-task `cost` object (`piUsd`, `skydiveUsd`, `totalUsd`, `totalCny`, `costBudgetUsd`, `withinCostBudget`, `model`, `pricingTier`, `pricingSource`, `estimated`, `breakdown`).
- **`scores.json`** — aggregated machine-readable scores, mechanical flags, fine-grained Skydive token breakdown (`skydiveInputTokens` / `skydiveCacheReadTokens` / `skydiveOutputTokens`), and the `costSummary` cost-assessment panel.
- **`summary.md`** — human-readable report with top KPI cost lines, a `Cost Assessment` panel, per-task results (including a `Cost($/¥)` column), and failure breakdowns.

Each run reports **two independent tracks** side by side:

1. **Task truth metrics (unmodified)**:
   - `curated`: official core success rate **`SR` (x/12)** and E2E mechanism pass rate **`MechanismPass` (x/6)** reported separately.
   - `full`: upstream official **`SR` (x/100)** plus breakdowns per page / App / `NumericReasoningCategory`.
2. **Base-stack health score (100-point rubric, grade `S >= 92`, `A 85..91`, `B 70..84`, `C < 70`)** across four dimensions: verdict & artifact completeness (35), resilience & convergence discipline (25), tool-layer discipline (25), latency & token efficiency (15), plus **5 hard mechanical flags** (`SLOW_STEP`, `VIEWPORT_FOCUS_DRIFT`, `DEVICE_BUSY_CASCADE`, `MISSING_DUAL_VALUE`, `PRE_CONSENT_MUTATION`). `SLOW_STEP` applies the 2,500 ms threshold to interactive steps and a separate 6,000 ms navigation threshold to explicit `navigate` / `reload` / `open_url` steps **and** `click` / `press` steps that trigger a real page URL change (detected by comparing adjacent tick/event URL fields `url` / `before_url` / `after_url` / `page_url`, navigation-commit metadata, or stage-level `visited_urls` transitions for legacy runs); when session telemetry collection fails (`sessionAvailable=false` / `telemetryAvailable=false`), the task records a `TELEMETRY_UNAVAILABLE` soft flag and `telemetryWarnings` instead of raising the business red line `MISSING_DUAL_VALUE`.

### 4.1 Cost Assessment & Pricing Overrides

Cost is part of the evaluation rubric without touching official task truth:

- **Token basis**: Pi `piInputTokens` (uncached input), `cacheRead`, `piOutputTokens`, plus per-run Skydive `skydiveInputTokens` / `skydiveCacheReadTokens` / `skydiveOutputTokens` parsed from `summary.json.meta.token_usage` (or `events.jsonl` usage as fallback). Legacy summaries without a token breakdown gracefully fall back to an estimated input/output split and set `estimated: true` / `skydiveTokenUsageEstimated: true`. Model names are sanitized to the standard public model name (provider prefixes stripped) for pricing only.
- **Pure-function pricing** (`evals/sdk/pricing.mjs`): built-in public list prices in USD per 1M tokens (`input` / `cacheRead` / `output`) for common model families (`deepseek*` with offpeak/peak tiers, `gpt-4.1*`, `gpt-4o*`, `claude-sonnet*`, `gemini-2.5*`, `qwen*`, plus a deterministic fallback). No network calls and no credentials.
- **Efficiency dimension**: the 15-point efficiency score reserves 2.5 points for cost control (`health.breakdown.cost.score`, linear gradient from full score at budget to 0 at 2× budget); the existing five sub-scores are normalized to 12.5 points. Default per-task budget is `budgets.costUsd ?? 0.05` USD (configurable per task in `budgets.costUsd`). Exceeding the budget only records the soft flag **`COST_BUDGET_EXCEEDED`** in `flags` and `withinCostBudget: false` — it never changes `SR` / `MechanismPass`, hard red lines, or the grade cap.
- **Suite panel (`scores.json.costSummary` / `summary.md`)**: total cost (`totalUsd` / `totalCny`), Pi vs Skydive split (`piUsd` / `skydiveUsd` / shares), average cost per task (`avgPerTaskUsd` / `avgPerTaskCny`), **cost per effective pass** (`costPerPassUsd` / `costPerPassCny` = total cost / passed task count), over-budget task count and IDs (`overBudgetCount` / `overBudgetTaskIds`), and linear extrapolations from the current per-task average for the **18-task curated** (`extrapolation.curated18`) and **100-task full** (`extrapolation.full100`) presets.

Pricing environment overrides (applied to every task's cost calculation):

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ASD_EVAL_PRICE_INPUT_PER_1M` | Built-in table | Override uncached input price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_CACHE_READ_PER_1M` | Built-in table | Override cache-read input price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_OUTPUT_PER_1M` | Built-in table | Override output price (USD per 1M tokens) |
| `ASD_EVAL_PRICE_TIER` | `offpeak` | `offpeak` or `peak` tier (e.g. `deepseek*` peak is 2× offpeak) |
| `ASD_EVAL_USD_TO_CNY` | `7.25` | USD → CNY currency rate used for `totalCny` |

Full rubrics and flag definitions: [evaluation-architecture.md](evaluation-architecture.md).

---

## 5. Troubleshooting

- **Web `/admin` redirects to `localhost:51061` or `--check-env` reports `env-ctrl` not ready**: Start the standard container (`docker run -d --name webarena-shopping-admin -p 127.0.0.1:7780:80 -p 127.0.0.1:7781:8877 am1n3e/webarena-verified-shopping_admin:latest`), wait ~21–25 seconds after start, and retry `curl -fsS http://127.0.0.1:7781/status`. Confirm both ports `127.0.0.1:7780` and `127.0.0.1:7781` are published.
- **Web `--check-env` reports `admin_concurrent_sessions` failure / parallel tasks show `Your current session is terminated by another user of this account.`**: Confirm the container allows concurrent admin sessions (`admin/security/admin_account_sharing=1`) and flush Magento's config cache:
  ```bash
  docker exec webarena-shopping-admin /var/www/magento2/bin/magento config:set admin/security/admin_account_sharing 1
  docker exec webarena-shopping-admin /var/www/magento2/bin/magento cache:flush
  ```
  The suite's per-task `prepareTask` already clears stale cookies and injects a freshly minted admin session cookie, so this is only needed for custom/older containers whose DB has account sharing disabled.
- **Web `webarena_verified_python` check fails**: Create the standard evaluator venv with `python3.12 -m venv ~/.cache/anyscreendive-benchmarks/wav-venv && ~/.cache/anyscreendive-benchmarks/wav-venv/bin/pip install webarena-verified`, or point `ASD_WAV_PYTHON` at an equivalent Python 3.12 venv.
- **Web write tasks are not idempotent / `WA_DB_RESET_CMD` warnings**: Verify the baseline snapshot exists (`ls -lh ~/.cache/anyscreendive-benchmarks/shopping_admin_baseline.sql`), export the exact `WA_DB_RESET_CMD` from section 1.3, and test it manually once. If the baseline was captured after writes, recreate the container and re-snapshot.
- **Android `appsim_repo` / Python checks fail**: Clone the official repo and create the isolated venv exactly as in section 2.1 (`git clone https://github.com/Acrab-Agentic-Labs/AppSim.git ~/.cache/anyscreendive-benchmarks/AppSim`, `python3.12 -m venv ~/.cache/anyscreendive-benchmarks/appsim-venv`, install `requirements.txt` and `-e`), or override `ASD_APPSIM_DIR` / `ASD_APPSIM_PYTHON`.
- **Android `--check-env` fails APK or animation checks**: Verify `adb shell getprop ro.build.version.sdk` is `>= 33`, run `--install-apks` for the selected preset, and set all three animation scales to `0.0`. APKs must be `debuggable=true` (the locked Releases are).
- **APK downloads fail or are very slow**: Export `GITHUB_MIRROR` (prefix or `{url}` template) and/or `HTTPS_PROXY`/`HTTP_PROXY` before running `--install-apks`.
- **`BaselineExtractor` errors on `answer` / `hybrid` tasks**: Export `ANSWER_EXTRACTOR_API_KEY` and `ANSWER_EXTRACTOR_MODEL_NAME` (optionally `ANSWER_EXTRACTOR_API_BASE`; fallback names are `API_KEY` / `MODEL_NAME` / `API_BASE`) before launching `evals/run.mjs`; do not rely on `OPENAI_API_KEY`. The bridge intentionally fails loudly rather than scoring `False`.
- **`device not listed` / `DEVICE_BUSY` cascade**: Run `node core/dist/cli.mjs doctor`, verify `adb devices` (Android) or Chrome binary discovery (`chrome-cdp`), and make sure no previous task still holds the device lease (`409 DEVICE_BUSY`).
- **Core daemon unreachable / LLM authentication errors**: Ensure `anyscreendive serve` is running on the expected `ANYSCREENDIVE_PORT`, and `anyscreendive doctor` reports LLM health OK with your `.env` keys exported before starting `serve`.
- **Extending the evaluation harness**: Import `evals/sdk/index.mjs` directly from an external project and implement `BenchmarkSuite`; see [evaluation-architecture.md](evaluation-architecture.md) for the full contract and example.
