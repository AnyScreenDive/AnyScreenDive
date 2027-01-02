# AnyScreenDive

Cross-platform AI screen automation powered by the **Open Screen Protocol (OSP v1)**, a Node 24 control core, a React 19 workbench, and the Model-First **Skydive** visual execution engine.

[简体中文](README.zh-CN.md) | [Architecture](docs/architecture.md) | [Evaluation Architecture](docs/evaluation-architecture.md) | [OSP v1 Spec](docs/open-screen-protocol.md) | [Development Standards](docs/development-standards.md) | [Plugin Authoring](docs/plugin-authoring.md) | [Remote Auto-HTTPS](docs/remote-https.md) | [Benchmarks](docs/benchmarks.md)

## Overview

AnyScreenDive treats every interactive screen target—USB Android phones, managed Chrome browsers, Linux VNC remote desktops, managed local subprocesses (`spawn-provider`), and external HTTP/WS services (`http-provider`)—as a uniform OSP v1 device plugin.

- **Single device boundary (OSP v1)**: 4 primitives covering device lifecycle/optional `instance-crud`, 12-byte/53-bit binary streaming (`h264`, `jpeg`, `0x30` `dirty-rect` with `REFRESH`/`BATCH_END`), normalized input with `generation` guards, and deterministic HTTP JSON-RPC tools with per-device scoped Agent skills.
- **Zero Python required for device plugins**: Write plugins in TypeScript (`in-process`) or any language (`spawn-provider` / `http-provider`).
- **Standard LLM configuration**: OpenAI-Compatible, Anthropic, DeepSeek, and Ollama via `baseUrl` + `apiKey` with explicit `statefulKvCache` (default `false`) and optional split configs for Pi Harness vs. Skydive (`deepseek` and `qwen4` dialects).
- **Upstream zero-diff Skydive engine**: `skydive/upstream/` tracks [MiG-NJU/MiniSkydive](https://github.com/MiG-NJU/MiniSkydive) (Apache 2.0, baseline `f64c032`) via `git subtree`; all extensions live in `skydive/skydive_ext/`.
- **Process lifecycle & fault isolation**: Lifetime `core.lock`, `stdin` EOF parent watchdog (`ANYSCREENDIVE_PARENT_WATCHDOG=1`), per-owner orphan reconciliation, singleflight polling with bulkhead timeouts, and bounded 10s graceful shutdown.

![AnyScreenDive Workbench — Live Chrome Browser](docs/assets/workbench-chrome-live.png)

<p>
  <img src="docs/assets/workbench-home.png" width="49%" alt="AnyScreenDive Devices Home" />
  <img src="docs/assets/remote-https-setup.png" width="49%" alt="AnyScreenDive Remote HTTPS Setup Guide" />
</p>

## Repository Layout

- `packages/protocol/` — `@anyscreendive/protocol`: shared Zod schemas, TS types, and 12B/53-bit frame codecs
- `core/` — Node 24 daemon (`hono` + default-deny auth + `DeviceStreamHub` + Pi Harness + Skydive runner) and `anyscreendive` / `asd` CLI
- `plugins/` — Official built-in OSP v1 plugins: `usb-android`, `chrome-cdp`, `vnc-remote-desktop`
- `web/workbench/` — React 19 workbench with `MediaWorker` (`OffscreenCanvas` WebCodecs / JPEG / DirtyRect) and `en` / `zh-CN` UI
- `skydive/` — Python >=3.12 engine (`upstream/` subtree + `skydive_ext/` + `cases/` + `tests/`)
- `evals/` — Zero-build ESM evaluation harness (`evals/sdk/` + `websim-admin` [`curated 25 / full 100`] & `appsim` [`curated 34 / full 106`]; see [docs/evaluation-architecture.md](docs/evaluation-architecture.md) and [docs/benchmarks.md](docs/benchmarks.md))
- `skills/anyscreendive/SKILL.md` — CLI automation skill for external AI agents
- `scripts/` — Static governance, leak checks, CLI-skill sync verification, and end-to-end harness

## Requirements

- **Node.js** `>= 24.0.0` (native ESM)
- **Python** `>= 3.12` (for `skydive/`)
- Optional device tools depending on target plugins: `adb` (Android USB), Chrome/Chromium/Edge (Chrome CDP), `ffmpeg` (MP4 recording)

## Quick Start

### One-line install (macOS & Linux, recommended)

Zero-prerequisite installer supporting **macOS (Apple Silicon & Intel)** and **Linux (x64 & arm64)** — downloads the SHA-256-verified prebuilt release archive (zero `git` required), auto-provisions Node >= 24 & Python 3.12 if missing, and installs `~/.local/bin/{anyscreendive,asd}`:

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash
```

Start immediately with remote auto-HTTPS (Linux headless servers):

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash -s -- --remote
```

Then run `anyscreendive open` (or `anyscreendive doctor`). Pass `--from-source` to clone & build from git instead.

### Build from source

#### 1. Clone, install dependencies & build all 6 packages

```bash
git clone https://github.com/AnyScreenDive/AnyScreenDive.git
cd AnyScreenDive
npm run setup
npm run build
```

### 2. Create the Python 3.12 Skydive virtualenv

```bash
python3.12 -m venv skydive/.venv
skydive/.venv/bin/pip install --no-deps -e skydive/upstream
skydive/.venv/bin/pip install -e "skydive[dev]"
```

On Windows PowerShell:

```powershell
py -3.12 -m venv skydive\.venv
skydive\.venv\Scripts\python.exe -m pip install --no-deps -e skydive\upstream
skydive\.venv\Scripts\python.exe -m pip install -e "skydive[dev]"
```

### 3. Configure an LLM provider

Config files live at the OS-standard `env-paths` location (override with `ANYSCREENDIVE_CONFIG_DIR`):

- **macOS**: `~/Library/Preferences/anyscreendive/settings.json`
- **Linux**: `~/.config/anyscreendive/settings.json`
- **Windows**: `%APPDATA%\anyscreendive\Config\settings.json`

Data directory (override with `ANYSCREENDIVE_DATA_DIR`):

- **macOS**: `~/Library/Application Support/anyscreendive`
- **Linux**: `~/.local/share/anyscreendive`
- **Windows**: `%LOCALAPPDATA%\anyscreendive\Data`

Supported providers (`llm.default.provider`):

- **`openai-compatible`** (OpenAI `gpt-4o`, `gpt-4.1`, `o3`, `gpt-5`, vLLM, OpenRouter) — set `OPENAI_API_KEY` or enter key in Workbench Settings.
- **`anthropic`** (Claude Messages API `/v1/messages`) — set `ANTHROPIC_API_KEY`.
- **`deepseek`** — set `DEEPSEEK_API_KEY` (baseUrl `https://api.deepseek.com/v1`).
- **`ollama`** (local or LAN/Docker keyless) — `baseUrl: "http://127.0.0.1:11434"` (automatically normalized to `/v1`).

### 4. Verify environment & launch Workbench

```bash
node core/dist/cli.mjs doctor
node core/dist/cli.mjs open
```

`anyscreendive doctor` verifies Linux Chromium shared libraries (`chrome-libs`), CJK fonts (`zh-fonts`), and `ffmpeg` with H.264 encoder support (`libx264` / `libopenh264` / `h264_*`) alongside Node, Core, Python, `adb`, `scrcpy-server`, TLS, and LLM readiness. Recordings use crash-safe segmented MP4 output validated for `moov` integrity, and the Workbench automatically falls back to an adaptive JPEG screenshot frame pump on HTTP LAN (`insecure_context`) or non-WebCodecs browsers.

### 5. Run your first Chrome task

```bash
node core/dist/cli.mjs devices list --json
node core/dist/cli.mjs task run \
  --plugin chrome-cdp \
  --device <DEVICE_ID> \
  --app <APP_ID_OR_PACKAGE> \
  --host-tools <full|artifacts-only|none> \
  --prompt "Open https://example.org and verify the heading is visible" \
  --json
```

Pass `--app <app>` to resolve target identifiers via the configured `appCatalog` and `--host-tools <full|artifacts-only|none>` (`task run` defaults to `full`; `evals/run.mjs` defaults to `artifacts-only`) to sandbox Pi host tools during evaluations.

## Remote Auto-HTTPS

Zero-prerequisite install on macOS & Linux (`install.sh` auto-provisions Node >= 24, Python 3.12 via standalone `uv`, `~/.local/bin/{anyscreendive,asd}`, and Chromium when no browser is found — zero `sudo` needed for runtimes):

```bash
curl -fsSL https://github.com/AnyScreenDive/AnyScreenDive/releases/latest/download/install.sh | bash -s -- --remote
```

From an existing clone (`setup-linux.sh` forwards to `setup.sh`; supports `--prebuilt`, `--dev`, `--install-browser`, `--print-systemd` on Linux):

```bash
bash scripts/setup.sh --install-browser
bash scripts/setup.sh --print-systemd   # Linux only
```

Run Core remotely with zero-touch TLS (`custom` -> Let's Encrypt `acme` HTTP-01/DNS-01 -> `tailscale` -> Auto Local CA `local-ca` fallback) on a single multiplexed port:

```bash
anyscreendive serve --remote
anyscreendive auth reset-password
anyscreendive tls info
anyscreendive tls trust-cmd
anyscreendive open --print-url
```

In `local-ca` mode, `http://<host>:<port>` redirects (`302 /setup?from=root`) to a minimal dual-tab `/setup` guide (auto-jumping straight to `https://` without flashing once your browser trusts the cert, while opening `http://<host>:<port>/setup` directly always stays put). Install the root CA with one command (`curl -fsSL http://<host>:<port>/tls/trust.sh | bash` on macOS/Linux, `irm http://<host>:<port>/tls/trust.ps1 | iex` on Windows), or continue directly via the inline Chrome warning walkthrough (`?cert=bypass` shows a dismissible banner inside the Workbench, and **Settings → Access** keeps a permanent cert-trust row). First-run HTTPS visits prompt you to set a sign-in password (`>= 6` chars, persisted as salted `scrypt` in `<configDir>/remote-auth.json`; reset anytime with `anyscreendive auth reset-password`). `install.sh` supports `--version`, `--dir`, `--from-source`, `--branch`, `--repo-url`, `--install-browser`, `--no-browser`, `--remote`, and `--dev`. `open` automatically prints the bootstrap URL on headless Linux (`DISPLAY` and `WAYLAND_DISPLAY` unset). Browser discovery checks `ANYSCREENDIVE_BROWSER_BIN`, `CHROME_PATH`, system Chrome/Chromium (`/snap/bin/chromium`), Edge, and Playwright's Chromium cache. Android `scrcpy-server` auto-download supports `SCRCPY_SERVER_PATH` and `ANYSCREENDIVE_SCRCPY_MIRROR_URL`. See [docs/remote-https.md](docs/remote-https.md) for Cloudflare DNS-01, `systemd --user` setup, and SHA-256-verified CA trust details.

## Multi-App Collaboration Architecture

AnyScreenDive supports cross-application workflows across mobile and hybrid targets without hardcoding app-specific rules into the open-source core:

- **Vendor-neutral `AppCatalog`**: `AppDescriptor` and `resolveAppDescriptor` (`packages/protocol/src/app-catalog.ts`) map `appId`, `aliases`, and platform-specific package names/URI schemes. Hosts inject catalogs via `CoreExtensionHooks.appCatalog` (defaults to `[]` in open source), while unknown names pass through verbatim.
- **Objective `ForegroundAppAware` focus telemetry**: Targets expose live focus state via `get_foreground_app` and single-call `adb_shell_info` (including `isKeyguardShowing`, `isSecureWindow`, and `imeShown`), plus device clipboard reads via scrcpy `DeviceMessage` `get_clipboard` (returning `CAPABILITY_UNSUPPORTED` when unavailable).
- **Anti-yank-back lifecycle guard**: Execution tracks the initial `entry_package` separately from dynamic runtime `foreground_package` and records `app_transitions`, preventing automatic relaunch logic from pulling an agent out of a legitimate cross-App target (such as OAuth or system verification hosts).
- **4-level dynamic focus tool routing & prompt pruning**: Tool dispatch resolves in strict order: `explicit args.app/package > foreground_package > wildcard/RemoteHttpToolkit > entry_package`, and prompt assembly prunes tool instructions to `involved_apps` to stay concise across multi-App sessions.

## Flagship Benchmark Quickstarts

Run both independent open-source evaluation suites strictly through the public CLI and OSP v1 tools (zero LLM-as-a-judge for official task success). See [docs/benchmarks.md](docs/benchmarks.md) for prerequisites and full flags.

### 1. Web: `WebSim` (`websim-admin`: `curated 25 / full 100`)

16 simulated server/static-asset fault tasks are injected and cleaned via `POST`/`DELETE /api/__eval/fault` (with hit counts read from `GET /api/__eval/state` `faultSummary`; only `WS-C03` declares `mockTarget: "browser"`). `curated` 25 tasks (`14 official + 11 e2e_mechanics`; `18 en + 7 zh`; `18 RO + 7 write`; `pass: 22 / fail: 2 / inconclusive: 1`) and `full` 100 tasks (`80 official + 20 e2e_mechanics`; `65 en + 35 zh`; `71 RO + 29 write`; `pass: 90 / fail: 6 / inconclusive: 4`). Evaluation runs default to `--host-tools artifacts-only` (`task run` defaults to `full`).

```bash
git clone https://github.com/AnyScreenDive/WebSim.git ~/.cache/anyscreendive-benchmarks/WebSim
(cd ~/.cache/anyscreendive-benchmarks/WebSim && npm install && npm run build)
node --no-warnings=ExperimentalWarning ~/.cache/anyscreendive-benchmarks/WebSim/server/index.mjs \
  --port 7890 --db :memory: --eval-mode &

node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --check-env
node evals/run.mjs --suite websim-admin --preset curated \
  --device chrome-cdp:<CHROME_DEVICE_ID> --out-dir ./temp_data/eval-runs/websim-curated
```

### 2. Mobile: `OmniLife-AppSim v2.3.1` (`appsim`: `curated 34 / full 106`)

Uses a 6-APK Redroid 13 setup (`OmniLife-AppSim v2.3.1` `dev.omnilife.app` + companion `AuthSim v2.3.1` `dev.omnilife.authsim` OAuth host + cleaned upstream Top-4 AppSim breadth apps, `OMNILIFE_APK_VERSION=2.3.1`): `curated` 34 tasks (`24` single-app + `4` cross-app `OL-MA-01/02/03/06` + `6` upstream Top-4; `18 official + 16 e2e_mechanics`; `27 zh + 7 en`; `11 RO + 23 write`; `pass: 30 / fail: 2 / inconclusive: 2`) and `full` 106 tasks (`60` single-app + `6` cross-app `OL-MA-01..06` + `40` upstream Top-4; `71 official + 35 e2e_mechanics`; `89 zh + 17 en`; `53 RO + 53 write`; `pass: 94 / fail: 8 / inconclusive: 4`), with `106/106` 8-field tiered budgets and `appTransitions` / `distinctAppsVisited` telemetry.

```bash
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --check-env
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --install-apks
node evals/run.mjs --suite appsim --preset curated \
  --device usb-android:<ANDROID_SERIAL> --out-dir ./temp_data/eval-runs/android-curated
```

## Quick Checks

```bash
bash scripts/repo-lint.sh --check-upstream
node scripts/leak-check.mjs
node scripts/check-cli-skill-sync.mjs
bash scripts/repo-lint.sh
npm run build
npm test
```

## Runtime Overrides

Defaults: CLI `anyscreendive` / `asd`, port `19627` (dev `19628`), config via OS-standard `env-paths` (see Quick Start above).

Override via environment variables:

- `ANYSCREENDIVE_APP_NAME`
- `ANYSCREENDIVE_PORT`
- `ANYSCREENDIVE_DATA_DIR`
- `ANYSCREENDIVE_CONFIG_DIR`

## License

AnyScreenDive is licensed under the [MIT License](LICENSE). Third-party attributions, including the Apache 2.0 `skydive/upstream/` subtree, are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
