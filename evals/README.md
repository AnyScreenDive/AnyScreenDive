# AnyScreenDive 30-Case Cross-Platform Evaluation Suite

Self-contained, zero-mock regression benchmarks covering all three official OSP v1 plugins:

- **`evals/chrome/`** (`CHR-01` to `CHR-10`): Managed Chrome (`chrome-cdp`) against local deterministic web fixtures (delayed async tables, transient 503 recovery, blind HTTP mock troubleshooting, horizontal scroll tables, anti-hallucination numeric falsification, multi-tab ledger reconciliation, date/modal write actions, popup obstruction, strict pure-Pi tool orchestration, and 15-step endurance).
- **`evals/vnc/`** (`VNC-01` to `VNC-10`): Linux Remote Desktop (`vnc-remote-desktop`) against local/remote X11 desktop fixtures (`xterm` + Python Tkinter desktop apps covering delayed UI rendering, transient dialog retry, blind lockfile/env fault recovery, scrollable log discovery, anti-hallucination negative checks, cross-window numeric ledger reconciliation, `2560x1440` ExtendedDesktopSize + clipboard/shortcut control, popup/focus recovery, strict pure-Pi tool orchestration, and multi-window endurance).
- **`evals/android/`** (`AND-01` to `AND-10`): Android USB / ADB (`usb-android`) using standard AOSP system apps (`Settings`, `Calculator`, `Clock`) plus a local mobile-viewport web fixture bridged via `adb reverse` (zero proprietary apps required).

All three suites follow one unified **Tier-1** contract (deterministic, local, zero external network):
- Schema: [`suite.schema.json`](./suite.schema.json)
- 100-point rubric + 5 hard mechanical checks: [`SCORING_RUBRIC.md`](./SCORING_RUBRIC.md)
- Pure metrics/hard-check module: [`eval-metrics.mjs`](./eval-metrics.mjs)
- Unified runner: [`run-eval.mjs`](./run-eval.mjs)
- Real Chrome + Core + Skydive EOF resilience verifier: [`chrome/verify-resilience.mjs`](./chrome/verify-resilience.mjs)
- Optional **Tier-2** public real-world exploratory catalog (excluded from CI): [`tier2/README.md`](./tier2/README.md)

## Quick Usage

```bash
# Validate all 30 case definitions and fixture modules offline
node evals/run-eval.mjs --validate-only

# Run a single platform suite against a running AnyScreenDive Core daemon
node evals/run-eval.mjs --suite chrome --device-id <chromeDeviceId>
node evals/run-eval.mjs --suite vnc --device-id <vncDeviceId>
node evals/run-eval.mjs --suite android --device-id <androidDeviceId>

# Run a single case
node evals/run-eval.mjs --suite chrome --case CHR-01 --device-id <chromeDeviceId>
```

Environment overrides:
- `ANYSCREENDIVE_CORE_URL`: Core base URL (default `http://127.0.0.1:19627`).
- `ANYSCREENDIVE_TOKEN`: Core Bearer token (auto-read from `core.lock` / config if omitted).
- `ANYSCREENDIVE_DATA_DIR`: Data directory used to inspect `pi-sessions/` and `runs/` telemetry.
