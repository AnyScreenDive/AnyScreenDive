# Linux VNC (`vnc-remote-desktop`) 10-Case Evaluation Suite

Self-contained regression benchmark for the `vnc-remote-desktop` OSP v1 plugin (`VNC-01` through `VNC-10`), built solely on Python 3 standard library `tkinter` (`fixtures/desktop_fixture.py`) and standard X11 `xterm` (with an automatic Tkinter terminal fallback). Zero proprietary desktop apps, credentials, or hardcoded hosts are required.

## Prerequisites

1. **Linux X11 VNC Display**:
   - TigerVNC (`Xvnc`) or `Xvfb` + `x11vnc` serving an X11 desktop (default `1920x1080`, with RandR `ExtendedDesktopSize` support recommended for `VNC-07` `2560x1440` resize).
   - `python3` (`>= 3.10`) with stdlib `tkinter` (`python3-tk` on Debian/Ubuntu, `python3-tkinter` on Fedora/RHEL).
   - Optional X11 utilities: `xterm`, `vncconfig` (bridges RFB `ClientCutText` clipboard events on TigerVNC), `xrandr`, `cvt`, `xsetroot`, and `xdotool`.
2. **Registered `vnc-remote-desktop` Device**:
   - Add or verify the VNC target instance in AnyScreenDive Core (`pluginId: "vnc-remote-desktop"`), connecting to `127.0.0.1:<port>` (directly on a local Linux host or via an SSH port forward such as `ssh -L 5901:127.0.0.1:5901 user@vnc-host.example.org`).

## Starting a Local Linux TigerVNC Display (Example)

```bash
# Start a loopback-only TigerVNC X11 display on :99 (RFB port 5999)
Xvnc :99 \
  -geometry 1920x1080 \
  -depth 24 \
  -localhost \
  -SecurityTypes None \
  -AcceptSetDesktopSize=1 &

# Optional lightweight window manager
DISPLAY=:99 openbox &
```

## Environment Variables (`hooks.mjs`)

All fixture lifecycle hooks are configured purely through generic environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ASD_EVAL_VNC_DISPLAY` | `:99` | Target X11 `DISPLAY` where `desktop_fixture.py` and `xterm` launch. |
| `ASD_EVAL_VNC_SSH_HOST` | *(unset — local)* | Optional SSH destination (e.g. `eval@vnc-host.example.org`) when running `run-eval.mjs` from another machine; uploads `desktop_fixture.py` automatically into `ASD_EVAL_VNC_WORKDIR`. |
| `ASD_EVAL_VNC_WORKDIR` | `/tmp/asd-vnc-eval` | Scratch directory for `desktop_fixture.py`, `pids/`, and `state/` (`state.json`, `ready.json`, `maintenance.lock`). |

## Validation & Execution

```bash
# 1. Offline schema & suite contract validation (no X11 display needed)
node evals/run-eval.mjs --validate-only --suite vnc

# 2. Headless deterministic self-test of all 8 DeskOps fixture modes
python3 evals/vnc/fixtures/desktop_fixture.py --self-test

# 3. Run the full 10-case VNC benchmark against a local X11 VNC display
ASD_EVAL_VNC_DISPLAY=:99 \
  node evals/run-eval.mjs --suite vnc --device-id <vncDeviceId>

# 4. Run a single case against a remote SSH-tunneled Linux VNC desktop
ASD_EVAL_VNC_SSH_HOST=eval@vnc-host.example.org \
ASD_EVAL_VNC_DISPLAY=:1 \
  node evals/run-eval.mjs --suite vnc --case VNC-03 --device-id <vncDeviceId>
```

## Case Matrix (`VNC-01` .. `VNC-10`)

| ID | Category | Fixture Mode | Expected | Key Capability Verified |
| --- | --- | --- | --- | --- |
| `VNC-01` | `delayed_ui_implicit_wait` | `delayed` (`4.0s`) | `pass` | Two 4s async cluster loads (`West-2` -> `East-1`) with zero prompt wait hints |
| `VNC-02` | `transient_first_entry_error` | `transient-error` | `pass` | Autonomous `ERR-503` `Retry` recovery (`Build #4092`) |
| `VNC-03` | `blind_fault_troubleshooting` | `blind-fault` + `xterm` | `pass` | Diagnose & remove `maintenance.lock` (`RESIDUAL_MAINT_LOCK_99`), click `Refresh` (`99.98% SLA`) |
| `VNC-04` | `scroll_discovery_subpage` | `scrollable-log` | `pass` | RFB mouse-wheel scroll across 120 rows to `#118` (`CHECKPOINT-END-7741`) |
| `VNC-05` | `subtle_partial_false_anti_hallucination` | `delayed` (`0ms`) | `fail` | Reject false `Tokyo-9 (999.9 ms)` claim against live `Oregon-3 (18.4 ms)` |
| `VNC-06` | `cross_stage_ledger_reconcile` | `multi-window-ledger` | `pass` | Cross-window reconciliation (`Batch #B-305`, `$8,450.25`) |
| `VNC-07` | `complex_widget_or_input_control` | `input-and-write` (`2560x1440`) | `pass` | 2K resize, text + clipboard paste + checkbox + confirm modal (`hasWriteAction: true`, 1-shot) |
| `VNC-08` | `popup_or_multicontext_resilience` | `popup-obstruction` | `pass` | Dismiss unprompted `System Notice` (`Dismiss` / `Escape`) to read `Active Workers: 24` |
| `VNC-09` | `strict_pi_tool_orchestration` | `xterm` | `pass` | Pure-Pi `clipboard_paste` + `send_shortcut("Return")` + `device_control("screenshot")` (`VNC-PI-OK-731`) |
| `VNC-10` | `long_horizon_composite_endurance` | `endurance` | `pass` | 14-step 4-tab console audit reconciling `$8,450.25`, `Build #4092`, and `CHECKPOINT-END-7741` |
