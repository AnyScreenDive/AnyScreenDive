# AnyScreenDive

Cross-platform AI screen automation powered by the **Open Screen Protocol (OSP v1)**, a Node 24 control core, a React 19 workbench, and the Model-First **Skydive** visual execution engine.

[简体中文](README.zh-CN.md) | [Architecture](docs/architecture.md) | [OSP v1 Spec](docs/open-screen-protocol.md) | [Development Standards](docs/development-standards.md) | [Plugin Authoring](docs/plugin-authoring.md) | [Remote Auto-HTTPS](docs/remote-https.md)

## Overview

AnyScreenDive treats every interactive screen target—USB Android phones, managed Chrome browsers, Linux VNC remote desktops, managed local subprocesses (`spawn-provider`), and external HTTP/WS services (`http-provider`)—as a uniform OSP v1 device plugin.

- **Single device boundary (OSP v1)**: 4 primitives covering device lifecycle/optional `instance-crud`, 12-byte/53-bit binary streaming (`h264`, `jpeg`, `0x30` `dirty-rect` with `REFRESH`/`BATCH_END`), normalized input with `generation` guards, and deterministic HTTP JSON-RPC tools with per-device scoped Agent skills.
- **Zero Python required for device plugins**: Write plugins in TypeScript (`in-process`) or any language (`spawn-provider` / `http-provider`).
- **Standard LLM configuration**: OpenAI-Compatible, Anthropic, DeepSeek, and Ollama via `baseUrl` + `apiKey` with explicit `statefulKvCache` (default `false`) and optional split configs for Pi Harness vs. Skydive (`deepseek` and `qwen4` dialects).
- **Upstream zero-diff Skydive engine**: `skydive/upstream/` tracks [MiG-NJU/MiniSkydive](https://github.com/MiG-NJU/MiniSkydive) (Apache 2.0, baseline `f64c032`) via `git subtree`; all extensions live in `skydive/skydive_ext/`.
- **Process lifecycle & fault isolation**: Lifetime `core.lock`, `stdin` EOF parent watchdog (`ANYSCREENDIVE_PARENT_WATCHDOG=1`), per-owner orphan reconciliation, singleflight polling with bulkhead timeouts, and bounded 10s graceful shutdown.

## Repository Layout

- `packages/protocol/` — `@anyscreendive/protocol`: shared Zod schemas, TS types, and 12B/53-bit frame codecs
- `core/` — Node 24 daemon (`hono` + default-deny auth + `DeviceStreamHub` + Pi Harness + Skydive runner) and `anyscreendive` / `asd` CLI
- `plugins/` — Official built-in OSP v1 plugins: `usb-android`, `chrome-cdp`, `vnc-remote-desktop`
- `web/workbench/` — React 19 workbench with `MediaWorker` (`OffscreenCanvas` WebCodecs / JPEG / DirtyRect) and `en` / `zh-CN` UI
- `skydive/` — Python >=3.12 engine (`upstream/` subtree + `skydive_ext/` + `cases/` + `tests/`)
- `skills/anyscreendive/SKILL.md` — CLI automation skill for external AI agents
- `scripts/` — Static governance, leak checks, CLI-skill sync verification, and end-to-end harness

## Requirements

- **Node.js** `>= 24.0.0` (native ESM)
- **Python** `>= 3.12` (for `skydive/`)
- Optional device tools depending on target plugins: `adb` (Android USB), Chrome/Chromium/Edge (Chrome CDP), `ffmpeg` (MP4 recording)

## Quick Start

### 1. Clone, install dependencies & build all 6 packages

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

### 5. Run your first Chrome task

```bash
node core/dist/cli.mjs devices list --json
node core/dist/cli.mjs task run \
  --plugin chrome-cdp \
  --device <DEVICE_ID> \
  --prompt "Open https://example.org and verify the heading is visible" \
  --json
```

## Remote Linux Auto-HTTPS

Zero-prerequisite one-line install on Linux (auto-provisions Node >= 24, Python 3.12 via standalone `uv`, `~/.local/bin/{anyscreendive,asd}`, Chromium + `ldd` shared-lib auto-install, and mirror selection — zero `sudo` needed for runtimes):

```bash
curl -fsSL https://raw.githubusercontent.com/AnyScreenDive/AnyScreenDive/main/scripts/install.sh | bash
# Or install and immediately start remote HTTPS:
curl -fsSL https://raw.githubusercontent.com/AnyScreenDive/AnyScreenDive/main/scripts/install.sh | bash -s -- --remote
```

From an existing clone (supports `--dev`, `--install-browser`, `--print-systemd`):

```bash
bash scripts/setup-linux.sh --install-browser
bash scripts/setup-linux.sh --print-systemd
```

Run Core remotely with zero-touch TLS (`custom` -> Let's Encrypt `acme` HTTP-01/DNS-01 -> `tailscale` -> Auto Local CA `local-ca` fallback) on a single multiplexed port:

```bash
anyscreendive serve --remote
anyscreendive auth reset-password
anyscreendive tls info
anyscreendive tls trust-cmd
anyscreendive open --print-url
```

In `local-ca` mode, opening `http://<host>:<port>` lands on a built-in dual-tab `/setup` guide (download `ca.crt` + verify SHA-256, or proceed directly with an inline SVG walkthrough). First-run HTTPS visits prompt you to set a remote passcode (`>= 6` chars, persisted as salted `scrypt` in `<configDir>/remote-auth.json`; reset anytime with `anyscreendive auth reset-password`). `install.sh` supports `--dir`, `--branch`, `--repo-url`, `--no-browser`, `--remote`, and `--dev`. `open` automatically prints the bootstrap URL on headless Linux (`DISPLAY` and `WAYLAND_DISPLAY` unset). Browser discovery checks `ANYSCREENDIVE_BROWSER_BIN`, `CHROME_PATH`, system Chrome/Chromium (`/snap/bin/chromium`), Edge, and Playwright's Chromium cache. Android `scrcpy-server` auto-download supports `SCRCPY_SERVER_PATH` and `ANYSCREENDIVE_SCRCPY_MIRROR_URL`. See [docs/remote-https.md](docs/remote-https.md) for Cloudflare DNS-01, `systemd --user` setup, and SHA-256-verified CA trust one-liners.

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
