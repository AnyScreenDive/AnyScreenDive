---
name: anyscreendive
description: "Control AnyScreenDive devices (USB Android, managed Chrome CDP, VNC remote desktops, and OSP v1 plugins) via the anyscreendive/asd CLI: list/add/remove devices, run non-interactive AI tasks, manage sessions and plugins, check status, and open the workbench UI."
license: MIT
metadata:
  requires:
    bins: ["anyscreendive"]
---

# anyscreendive

CLI entrypoint (`anyscreendive` or alias `asd`) for the headless AnyScreenDive Node 24 Core daemon and Skydive automation engine.

## 1. Defaults, Daemon & Interaction Modes

- Default port: `19627` (dev: `19628`), config dir: `~/.config/anyscreendive`.
- Overrides: `ANYSCREENDIVE_APP_NAME`, `ANYSCREENDIVE_PORT`, `ANYSCREENDIVE_DATA_DIR`, `ANYSCREENDIVE_CONFIG_DIR`.
- First CLI invocation reuses or starts the matching Core daemon automatically.
- **Cold-start LLM requirement**: before running `task run`, configure an LLM endpoint (`baseUrl` + `apiKey`, e.g. OpenAI-Compatible, Anthropic, DeepSeek, or Ollama) in Web Workbench Settings or `settings.json` / standard provider env vars.
- Interaction mode:
  - Web Workbench UI runs with `interactionMode: "interactive"` (supports inline `ask_user` prompts).
  - CLI (`task run`) and `POST /api/v1/tasks` always run with `interactionMode: "non_interactive"` and never block waiting for a GUI prompt.

## 2. Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (`ok: true`, `outcome: "pass"` for tasks) |
| `1` | Failure, `inconclusive` verdict (`outcome: "inconclusive"`, never treated as pass), `DEVICE_BUSY`, or runtime error |
| `2` | Invalid arguments or configuration error |
| `3` | `needs_input` (`status: "needs_input"`, `ok: false`); JSON includes `status`, `sessionId`, and `pendingQuestion` |

## 3. Devices (`devices`)

Device addresses use two segments (`<pluginId>` and `<deviceId>`) so IDs containing colons (such as wireless ADB endpoints) remain unambiguous.

```bash
anyscreendive plugins list --json
anyscreendive devices list --json
anyscreendive devices add --plugin <PLUGIN_ID> --config-json '{"name":"Desktop","host":"example.local","port":5900}' --json
anyscreendive devices add --plugin <PLUGIN_ID> --config-file ./device.json --json
anyscreendive devices remove --plugin <PLUGIN_ID> --device <DEVICE_ID> --json
```

- Run `plugins list --json` first to inspect each plugin's `instanceConfigSchema` (required keys, defaults, `enumLabels`, and `x-envAlternative`) before calling `devices add --config-json`.
- **Secrets**: prefer env-var references (such as `passwordEnv`) or `--config-file -` (stdin) for scripted configs; fields marked `format: "secret"` passed once to `devices add` are stored by the plugin in private `0o600` files and never echoed back.

## 4. AI Tasks (`task`)

```bash
anyscreendive task run --plugin <PLUGIN_ID> --device <DEVICE_ID> --prompt "Verify home page loads" --url https://example.com --timeout 900 --json
anyscreendive task run --plugin <PLUGIN_ID> --device <DEVICE_ID> --app <APP_ID_OR_PACKAGE> --prompt "Verify main screen" --json
anyscreendive task run --plugin <PLUGIN_ID> --device <DEVICE_ID> --prompt-file ./case.txt --host-tools artifacts-only --new-session --force --async --json
anyscreendive task run --plugin <PLUGIN_ID> --device <DEVICE_ID> --session-id <SESSION_ID> --answer "value" --json
anyscreendive task status --plugin <PLUGIN_ID> --device <DEVICE_ID> --task-id <TASK_ID> --json
anyscreendive task stop --plugin <PLUGIN_ID> --device <DEVICE_ID> --json
```

- Always pass `--json` for structured automation output on `stdout` (progress logs stream to `stderr`); errors exit non-zero and still emit `{ ok: false, errorCode, error }` JSON on `stdout`.
- `--timeout` is in **seconds** (default `900`), with a `+10s` client polling buffer before calling `task stop` and fetching the flushed snapshot. Pass `--url <URL>` to append a target URL when absent from the prompt, `--app <APP_ID_OR_PACKAGE>` to resolve an app identifier via the configured `appCatalog`, `--host-tools <full|artifacts-only|none>` to sandbox Pi host tools (default `full`), `--new-session` to start a fresh conversation, or `--force` to supersede an active run on the same device.
- On exit code `3`, read `pendingQuestion` and resume with `--session-id <SESSION_ID> --answer <TEXT>` (or `--answer-file <PATH>`).
- In Pi, use `run_skydive_case` with `goal` (or `prompt`) and optional `url` / `viewport` for web setup. Use `record_run_review` to persist a completed run review. The Skydive engine exposes this persistence through `python -m skydive_ext review <RUN_DIR> --payload-file <JSON_FILE>`, which returns `0` on success or `1` on a review failure.
- Do not blindly retry tasks when `hasWriteAction` is `true` or after a `504` `outcomeUnknown: true` timeout.

## 5. Sessions (`sessions`)

```bash
anyscreendive sessions list --limit 20 --json
anyscreendive sessions show <SESSION_ID> --json
anyscreendive sessions show <SESSION_ID> --json --no-media
anyscreendive sessions export <SESSION_ID> --out ./session.md --json
anyscreendive sessions rename <SESSION_ID> --title "Regression run" --json
anyscreendive sessions delete <SESSION_ID> --json
```

- `sessions show --no-media` omits inline base64 screenshot payloads (`toolCalls[].mediaUrl`, `aguiSurfaces[].items[].imageUrl`) for compact telemetry/scripting queries while keeping messages, tool calls, run cards, token usage, and context state intact.
- `sessions delete` permanently removes the session's JSONL transcript, `.ui.json` projection, and linked `chat-media/` attachments.

## 6. Plugins (`plugins`)

```bash
anyscreendive plugins list --json
anyscreendive plugins register --id <PLUGIN_ID> --name "My Plugin" --base-url http://127.0.0.1:19700 --token-env MY_PLUGIN_TOKEN --json
anyscreendive plugins register --id <PLUGIN_ID> --name "My Plugin" --base-url http://127.0.0.1:19700 --token-stdin --json
anyscreendive plugins remove <PLUGIN_ID> --json
```

- Runtime registration enforces `ospVersion: "1"`, rejects `mode`/`command`, and restricts `baseUrl` to loopback unless allowlisted in `settings.json` (`allowedRemotePluginHosts`).

## 7. Browser, Remote Serve, TLS, Open, Status & Doctor

```bash
anyscreendive browser install --with-deps --json
anyscreendive serve --remote --port 19627
anyscreendive serve --remote --password <PASSCODE> --port 19627
anyscreendive serve --remote --domain asd.example.com --acme-email admin@example.com
anyscreendive auth set-password --password <PASSCODE> --json
anyscreendive auth reset-password --json
anyscreendive tls info --json
anyscreendive tls trust-cmd --json
anyscreendive open --print-url --json
anyscreendive open --plugin <PLUGIN_ID> --device <DEVICE_ID> --json
anyscreendive skills sync --json
anyscreendive status --json
anyscreendive doctor --json
```

- `browser install` auto-probes Playwright CDN (`cdn.playwright.dev`, `playwright.azureedge.net`, `npmmirror.com/mirrors/playwright`) and npm registries, installs Chromium (pass `--force` to reinstall or `--with-deps` on Linux), checks Linux shared libraries via `ldd` (auto-running `install-deps` and re-checking when root/passwordless sudo is available, otherwise reporting missing `.so` names), and respects `PLAYWRIGHT_DOWNLOAD_HOST` / `NPM_CONFIG_REGISTRY`.
- `serve --remote` defaults to `--host 0.0.0.0 --tls auto` (custom -> ACME HTTP-01/DNS-01 -> Tailscale -> auto Local CA). In `local-ca` mode, plaintext HTTP `/` redirects (`302`) to the built-in `/setup` onboarding page and serves `/tls/ca.crt` directly. Pass optional `--password <pw>` (or `ANYSCREENDIVE_PASSWORD`); otherwise the first remote HTTPS browser visit prompts to create a passcode (`>= 6` chars).
- `auth set-password` / `auth reset-password` manage the persisted scrypt passcode hash (`<configDir>/remote-auth.json`, `0o600`); `reset-password` returns the server to first-run setup.
- `tls trust-cmd` prints the CA SHA-256 fingerprint and ready-to-paste client trust one-liners (remote `/tls/ca.crt` fetch+verify when Core is running).
- `doctor` checks Node 24, Core status, Python 3.12+ (`.venv` + imports), `chrome` (incl. `CHROME_PATH`, Playwright cache, and Linux userns sandbox auto-mode), Linux `chrome-libs` (missing shared `.so` libs), Linux `zh-fonts` (CJK rendering), `adb` (incl. `unauthorized`/`no permissions` udev hints), `scrcpy-server`, `ffmpeg` with H.264 encoder availability (`libx264` / `libopenh264` / `h264_*` for browser-playable crash-safe segmented MP4 recording), `tls` (tier, SANs, expiry, SHA-256 fingerprint), and LLM configuration, exiting `1` on required blockers (`node < 24` or missing Python/Skydive). On HTTP LAN or non-WebCodecs browsers, the Workbench automatically falls back to an adaptive JPEG frame pump.
- `asd` is a drop-in alias for `anyscreendive` across all commands above.
