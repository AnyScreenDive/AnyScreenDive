# Skydive Engine (`skydive_ext`)

Pure-Python (>=3.12) visual execution and auditing layer built on top of `MiG-NJU/MiniSkydive` (`skydive/upstream/`, Apache 2.0, kept strictly unmodified via `git subtree`).

## Architecture

- `skydive_ext/devices/` — OSP v1 loopback backend (`OspDeviceBackend` with 12B/53-bit frame decoding, `dirty-rect` `/screenshot` synthesis, `expectedGeneration` guard), H.264 SPS parser, pure-Pillow `MotionGate`, non-blocking `ffmpeg` MP4 recorder, plus lightweight standalone `local_adb` and `cdp_web` CLI fallbacks.
- `skydive_ext/tools/` — Generic `AppToolkit` contract, `RemoteHttpToolkit` (per-tool `timeoutMs + 5s`, `readOnly`/`idempotent` retry gating, dynamic `has_write_action` latch, `ledger_entries` forwarding), and `AppToolkitRegistry`.
- `skydive_ext/engine/` — CLI entrypoint (`python -m skydive_ext`) with single `stdin` reader-thread parent watchdog (`ANYSCREENDIVE_PARENT_WATCHDOG=1`), intent splitter folding plugin `splitterHints`/`setupTools` into cache hash, `SessionCoordinator` with monotonic budgets, `CompositeMobileExecutor`, async three-state `SidecarAuditor` (`pass` / `fail` / `inconclusive`), cross-stage ledger, ROI review, temporal audit, and model profiles (`deepseek`, `qwen4`).
- `skydive_ext/report/` — App-agnostic JSONL event recorder, canonical `run-card.json`, plain-text digests, HTML reports, forensics snapshots, and three-state verdict helpers.
- `cases/` — Public example cases for web, Android, and Linux desktop VNC targets.

## Local Setup & Verification

```bash
uv venv --python 3.12 skydive/.venv
uv pip install --python skydive/.venv/bin/python -e skydive/upstream -e "skydive[dev]"
skydive/.venv/bin/ruff check skydive/skydive_ext skydive/tests
skydive/.venv/bin/pytest skydive/tests
```

## Guardrails

- Never edit files inside `skydive/upstream/`.
- Decisions stay model-first: no OCR rule gates, keyword lists, loading-text dictionaries, coordinate exclusion zones, or experience caches.
- `stateful_kv` defaults to `False` and is never inferred from `127.0.0.1` or private IP addresses.
- Bare `::1` in `NO_PROXY`/`no_proxy` is normalized to `[::1]` via `sanitize_no_proxy()`.
