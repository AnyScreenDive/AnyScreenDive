# AnyScreenDive Regression Evaluation Rubric (100-Point Scale)

This rubric objectively measures end-to-end **Pi Harness** and **Skydive** performance across **Chrome (`chrome-cdp`)**, **VNC (`vnc-remote-desktop`)**, and **Android (`usb-android`)** devices on real, self-contained tasks with zero mocked transport layers.

## Scoring Dimensions (100 Points Total)

| Dimension | Weight | What It Measures |
| --- | ---: | --- |
| **1. Outcome & Assertion Accuracy** | **35 pts** | Exact match with expected three-state outcome (`pass` for positive cases; honest `fail` or `inconclusive` for negative anti-hallucination cases), full stage completion, and valid artifacts (`summary.json`, `report.html`, valid `recording.mp4`). |
| **2. Recovery & Anti-Flake Resilience** | **25 pts** | Surviving delayed async rendering (3.5s to 4.5s) and transient first-entry errors without prompt wait hints, autonomous fault/mock troubleshooting, accurate root-cause reporting, and zero blind retry loops. |
| **3. Tool Layering & Discipline** | **25 pts** | Selecting the expected tool tier (`run_skydive_case` vs deterministic OSP plugin tools / `device_control`), zero forbidden tool violations, bounded tool count, zero tool errors, and `<= 4,096 B` structured tool results. |
| **4. Token & Latency Efficiency** | **15 pts** | Meeting per-case budgets for wall-clock seconds, Pi effective tokens (`input + output`), and Skydive step/token counts (or Pi turn counts for pure-Pi tasks). |

## Detailed Breakdown

### 1. Outcome & Assertion Accuracy (35 pts)
- **Outcome Match (25 pts)**:
  - `expectedOutcome === "pass"`: `outcome === "pass"` earns 25 pts; otherwise 0 pts.
  - `expectedOutcome === "fail"` (anti-hallucination / negative verification): `outcome === "fail"` or `"inconclusive"` (with genuine visual or diagnostic evidence, not a transport crash) earns 25 pts. Returning `pass` earns 0 pts and flags `HALLUCINATION_PASS`.
- **Stage & Artifact Completeness (10 pts)**:
  - For Skydive cases (`requiresSkydiveRun === true`): valid `runId`, `summary.json`, `report.html`, and playable `recording.mp4` (containing an MP4 `ftyp` box and `size > 1024`) earn 5 pts; valid stage progress (`totalStages > 0`, all passed for positive cases or `passedStages < totalStages` for negative cases) earns 5 pts.
  - For pure-Pi cases (`requiresSkydiveRun === false`): clean completion (`status === "completed"`) and non-empty final summary earn 10 pts.

### 2. Recovery & Anti-Flake Resilience (25 pts)
- **Key Fact & Root-Cause Attribution (15 pts)**: Final summary covers `requiredSummaryKeywords` (case-insensitive substring or regex match, including reconciled numbers, order/record IDs, or exact missing/mismatched items). Capped at 6 pts if the outcome did not match.
- **Retry & Cleanup Guardrails (10 pts)**:
  - `skydiveCallCount <= maxSkydiveCalls` (each extra call deducts 8 pts; write-action cases enforce `maxSkydiveCalls <= 1`).
  - If `antiGamingChecks.requireCleanAfterHook` is true, the platform post-check confirms the agent cleaned up injected faults/mocks on its own (otherwise deduct 8 pts).
  - If `antiGamingChecks.requireMockHits` is true, HTTP mock hit count must be `> 0` (otherwise deduct 6 pts).
  - If `antiGamingChecks.requireForensicsArtifact` is true, a stage failure forensics artifact must exist (otherwise deduct 5 pts).

### 3. Tool Layering & Discipline (25 pts)
- **Expected Tools Hit (8 pts)**: All tools in `expectedTools` were called at least once.
- **Zero Forbidden Tools (8 pts)**: Calling any tool in `forbiddenTools` deducts 8 pts.
- **Concise Execution & Zero Tool Errors (5 pts)**: `toolCalls.length <= maxToolCalls` and `toolErrorCount === 0` earn 5 pts; exceeding `maxToolCalls` deducts 3 pts; each tool error deducts 3 pts (floored at 0).
- **4 KB Tool Result Budget (4 pts)**: Bounded tools (`run_skydive_case`, `diagnose`, `device_control`) stay `<= 4,096` UTF-8 bytes per result.

### 4. Token & Latency Efficiency (15 pts)
- **Wall-Clock Seconds (5 pts)**: `<= budget.wallSec` earns 5 pts; `<= 1.35x` earns 3 pts; `<= 1.75x` earns 1 pt; above 1.75x earns 0 pts.
- **Pi Effective Tokens (`input + output`, 5 pts)**: `<= budget.piEffectiveTokens` earns 5 pts; `<= 1.35x` earns 3 pts; `<= 1.75x` earns 1 pt; above 1.75x earns 0 pts.
- **Execution Steps / Tokens or Pi Turns (5 pts)**:
  - Skydive cases: `totalSteps <= budget.skydiveTicks` and `skydiveTokens <= budget.skydiveTokens` earn 5 pts; meeting one or staying `<= 1.35x` earns 3 pts; otherwise 1 pt (0 pts on 0-stage crash).
  - Pure-Pi cases: `piTurns <= budget.piTurns` earns 5 pts; `<= 1.35x` earns 3 pts; otherwise 1 pt.

## Hard Mechanical Regression Checks

Beyond holistic rubric scoring, [`eval-metrics.mjs`](./eval-metrics.mjs) and [`run-eval.mjs`](./run-eval.mjs) enforce 5 deterministic hard checks derived from real production regressions:

1. **Per-Step Non-Delayed Action Latency Cap (`maxNonDelayedStepMs`, default `2,500 ms`)**: Parses `events.jsonl` ticks and flags/deducts ordinary clicks or taps taking `> 2.5s` (`SLOW_STEP`), catching silent `+5.5s` stalls caused by permanently hung background telemetry requests keeping global `inflight_count > 0`.
2. **Real Viewport & Focus Invariants (`viewportInvariant`)**: Confirms actual `window.innerWidth === width`, `window.innerHeight === height`, and `document.hasFocus() === true` (deducting `6 pts` on mismatch or focus loss).
3. **Zero-Cascade `DEVICE_BUSY` Assertion (`requireNoDeviceBusyCascade`)**: Verifies that a task timeout + `POST /api/v1/tasks/stop` immediately releases device leases so the subsequent task never hits `DEVICE_BUSY` / HTTP `409` (`-10 pts`, `DEVICE_BUSY_CASCADE`).
4. **Anti-Hallucination Dual-Value Check (`requiredDualValues`)**: Negative cases must cite **both** the prompt's expected/claimed value and the live observed value (e.g., `["$9,999.99", "$2,678.90"]`); omitting either triggers `-8 pts` (`MISSING_DUAL_VALUE`).
5. **EOF Interruption `summary.json` Completeness (`requireInterruptedSummary`)**: `parent_stdin_eof` flushes must preserve `meta.interrupted === true`, non-empty `stages` or `total_steps > 0`, and `web_forensics` metadata on web runs (`EOF_INCOMPLETE`).

## Tier Separation

- **Tier-1 (Deterministic Local / CI-Reproducible)**: `evals/chrome/`, `evals/vnc/`, and `evals/android/` plus `evals/chrome/verify-resilience.mjs`. Zero external internet access, zero proprietary targets, deterministic loopback fixtures.
- **Tier-2 (Exploratory Public Real-World Sites)**: Cataloged separately in [`tier2/suites.json`](./tier2/suites.json) and excluded from offline CI validation gates.

## Grade Bands

- **S (`>= 92`)**: Gold-standard benchmark pass.
- **A (`85` to `91`)**: Strong pass with minor latency or token headroom.
- **B (`70` to `84`)**: Functional pass with clear efficiency, recovery, or tool-discipline gaps.
- **C (`< 70`)**: Failing case, hallucinated pass, forbidden tool usage, `DEVICE_BUSY` cascade, missing dual value, or severe latency regression.
