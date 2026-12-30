# AnyScreenDive

Cross-platform AI screen automation powered by the **Open Screen Protocol (OSP v1)**, a Node 24 control core, a React 19 workbench, and the Model-First **Skydive** visual execution engine.

[简体中文](README.zh-CN.md) | [Architecture](docs/architecture.md) | [OSP v1 Spec](docs/open-screen-protocol.md) | [Development Standards](docs/development-standards.md) | [Plugin Authoring](docs/plugin-authoring.md)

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

Defaults: CLI `anyscreendive` / `asd`, port `19627` (dev `19628`), config `~/.config/anyscreendive`.

Override via environment variables:

- `ANYSCREENDIVE_APP_NAME`
- `ANYSCREENDIVE_PORT`
- `ANYSCREENDIVE_DATA_DIR`
- `ANYSCREENDIVE_CONFIG_DIR`

## License

AnyScreenDive is licensed under the [MIT License](LICENSE). Third-party attributions, including the Apache 2.0 `skydive/upstream/` subtree, are listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
