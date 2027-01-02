# AnyScreenDive Project Direction & Multi-Agent Working Contract

This document aligns human contributors, single coding agents, and parallel multi-agent swarms on **where AnyScreenDive is heading** and **how to work effectively in this repository without breaking cross-layer contracts or drifting into single-task hacks**.

---

## 1. Project North Star & Evolution Direction

AnyScreenDive is an **open-source, plugin-first cross-platform AI screen-automation substrate**:

1. **Everything plugs in via OSP v1**: USB Android, managed Chrome CDP, VNC remote desktops, managed local child providers (`spawn-provider`), and external services (`http-provider`) all speak the same 4 OSP v1 primitives. Core, Pi, Skydive, and Workbench remain target-agnostic.
2. **Embeddable substrate for downstream distributions**: Downstream projects extend AnyScreenDive without forking Core by plugging into:
   - **OSP v1 device plugins** (any language, zero Python required),
   - **Typed host-injected `CoreExtensionHooks`** (`core/src/server/extension-types.ts`, always behind default-deny auth, zero `authProvider` override),
   - **Typed compile-time `WorkbenchExtensionPack`** (`web/workbench/src/extensions/types.ts`, zero dynamic runtime external JS UI plugin loaders),
   - **Zero-build ESM `evals/sdk/`** (`import { defineSuite, runSuite }` for external evaluation suites).
3. **Model-First general capability, never scenario patchwork**: Evolution moves forward strictly by fixing objective physical/contract bugs (perception, input, observability, telemetry), adding high-leverage cross-platform primitives, and validating on real-world benchmarks (`websim-admin` + `appsim`).

---

## 2. Priority Order When Choosing What to Build or Fix

When proposing or implementing changes, follow this priority ladder:

1. **Deterministic Physical & Contract Fidelity (Highest Priority)**: Broken eyes (clipped/stale frames, coordinate mismatch), broken hands (missing standard keys, broken `clear_text`, swallowed `/input` errors), or broken feedback loops (lost observations, duplicated ledger, false write-locks, missing CSS theme tokens).
2. **General Cross-Platform Primitives**: Only add a new tool or primitive when it passes all three criteria in [docs/engine-evolution-constitution.md](engine-evolution-constitution.md) (works across 10+ unfamiliar sites/apps, cannot be done reliably in 1–2 steps with existing primitives, returns objective facts with zero business heuristics).
3. **Deterministic Benchmark & E2E Hardening**: Keep `evals/` clean-machine reproducible, blacklist-audited, dual-track scored (`SR` / `MechanismPass` isolated from the Five-Dimensional Radar v2 & single-dimension red-line caps), validated by the non-LLM Golden Sanity Gate, and free of host-specific scratch paths.
4. **Prompt & Skill Subtraction**: Never fix a failure by adding app-, site-, control-, or task-specific prompt clauses. Only simplify or remove conflicting generic rules.

---

## 3. Multi-Agent & Swarm Working Discipline

The following rules prevent the highest-frequency failure modes observed in parallel multi-agent execution:

### 3.1 Protocol-First Sequencing & Zero-Overlap Ownership
- **Shared contracts land first**: Any change to `packages/protocol/` must be edited, built (`npm --prefix packages/protocol run build`), and tested before parallel workers touch `plugins/`, `core/`, or `web/workbench/`.
- **Strict file boundaries**: A parallel worker edits **only** files inside its assigned directories. If you discover a necessary change outside your ownership boundary, do **not** silently edit out-of-bounds files and do **not** silently ignore it — report the exact file, symbol, and reason in a `Follow-ups / Out-of-Scope` section so the coordinator can close it cleanly.
- **Keep `skydive/upstream/` untouched**: Never edit `skydive/upstream/` manually; upstream sync happens only as a dedicated `git subtree pull` step after active `skydive_ext/` work settles.

### 3.2 Verify Real Wire Contracts — Never Guess Field Names
Unit tests written against imagined JSON shapes pass locally and fail immediately on real runs. Before writing any cross-process consumer, bridge, reducer, or test, **inspect the actual producer code or live output**:

| Boundary | Common Drift Trap to Verify Against Producer |
|---|---|
| `evals/` ↔ `core/dist/cli.mjs` (`sessions show`) | Verify real message `role` (`"assistantTurn"` vs `"assistant"`), multi-run `run_skydive_case` aggregation, and `osp_<pluginId>_` tool name prefixes. |
| `core` ↔ `skydive_ext` (`events.jsonl` / `summary.json`) | Verify exact snake_case vs camelCase event fields, `action_cue` / `tick` coordinate space, `write_action`, `failure_kind`, and `verification_state`. |
| `core` ↔ `plugins/*` (OSP v1 HTTP/WS) | Verify `ToolSpec` (`readOnly`, `idempotent`, `writeAction`), structured `OspPluginError` (`status`, `errorCode`, `message`), and `generation` semantics. |
| `web/workbench` (Tailwind v4 + `dist/`) | Any custom CSS variable used as a Tailwind utility class (`border-wb-*`, `bg-wb-*`) **must** be registered under `@theme inline` in `web/workbench/src/styles/workbench.css` and verified in compiled `dist/workbench.css`. |

### 3.3 Forensic vs Synthesizer Separation (Mandatory for Post-Mortems)
Per [docs/engine-evolution-constitution.md](engine-evolution-constitution.md):
- **Single-task analysts** act strictly as forensic investigators (timeline, A/B/C attribution, exact `file:line` anchors for B-class bugs). They must **never** propose task-specific prompt recipes or specialized composite tools.
- **Cross-task synthesis** filters out A-class env/dataset defects, C-class single-sample variance, and whack-a-mole suggestions, promoting only proposals that pass all 5 gates of Article 6.

### 3.4 How to Write High-Signal Tests & Benchmarks (Positive Standard)
Caps (`< 1,000` LOC per file, `≤ 35%` test/prod LOC per package) are only the ceiling; every test or benchmark you add must actively protect real contracts (`docs/development-standards.md` §7):

- **Test contracts & invariants, not glue**: Cover pure state transitions, wire codecs, cross-boundary HTTP status + `errorCode`, CLI exit codes (`0/1/2/3`), process lifecycle/locks, and minimal deterministic bug reproductions. Skip pass-through glue, third-party library behavior, private call order, and prompt/copy wording.
- **Mutation check (red before green)**: Before keeping any new test, verify that reverting the core fix or invariant makes the test **fail immediately**. Delete happy-path tests that stay green without the fix.
- **Source-of-truth fixtures (zero self-consistent guesswork)**: Never invent upstream JSON shapes from memory in consumer tests. Derive fixtures from producer schemas/functions (`@anyscreendive/protocol`) or real loopback processes, and verify compiled `dist/` outputs when styling/bundling changes.
- **Domain consolidation & table-driven density**: Append to the existing domain test file first (never open a per-batch grab-bag file like `test_a_b_and_c.py`). Use compact table-driven boundary matrices instead of copy-pasted boilerplate tests. When I/O mixes with logic, extract a zero-I/O pure function for unit tests and write 1–2 real `127.0.0.1:0` loopback tests for the thin shell.
- **Honest E2E benchmarks (`evals/`)**: Layer benchmarks on real, clean-machine reproducible targets (zero scratch paths); audit upstream evaluator source + run live before adopting; keep official `SR` isolated from mechanics/health scores with anti-gaming evidence (dual-value proof + valid frames, real `503→200` HAR, `exit 3` pre-consent zero-mutation + `yes`/`no` branches); enforce deterministic reset hooks and never disturb a running Core daemon.

**Mandatory 4-Question Pre-Done Test Self-Check** (answer before reporting complete):
1. *Mutation*: If I revert my core production change, does the new test fail?
2. *Producer truth*: Did I verify every cross-process field name against real producer code/Schema/compiled `dist/`?
3. *Placement & budget*: Did I append to the right existing domain test file (no grab-bag batch file) while keeping package test LOC ≤ 35%?
4. *Purity*: Zero transport mocks, zero test-only constructor seams, zero natural-language prompt assertions?

### 3.5 Verification Gates Before Reporting Done
- Never claim completion from typecheck or unit tests alone when compiled artifacts or cross-layer wiring changed.
- Run package build + tests for every touched package, plus `node scripts/leak-check.mjs` (zero internal terms, private IPs, or scratch paths like `/tmp/*` or host home directories) and `node scripts/check-cli-skill-sync.mjs` whenever CLI behavior changes.
- On Linux environments with group-writable umask (`0002`), run `core` plugin-trust tests under `umask 0022`.

---

## 4. Document Navigation Map (By Task Type)

| If you are working on… | Read these first |
|---|---|
| Core / Pi / Skydive execution engine | [architecture.md](architecture.md), [development-standards.md](development-standards.md), [engine-evolution-constitution.md](engine-evolution-constitution.md) |
| Device plugins (`usb-android`, `chrome-cdp`, `vnc-remote-desktop`, external) | [open-screen-protocol.md](open-screen-protocol.md), [plugin-authoring.md](plugin-authoring.md) |
| Benchmarks, eval SDK, or post-mortem analysis | [evaluation-architecture.md](evaluation-architecture.md), [benchmarks.md](benchmarks.md), [engine-evolution-constitution.md](engine-evolution-constitution.md) |
| Web Workbench UI, animations, or live viewport | [.agents/skills/apple-design/SKILL.md](../.agents/skills/apple-design/SKILL.md), [development-standards.md](development-standards.md) |
| Remote HTTPS, TLS, auth, or deployment | [remote-https.md](remote-https.md), [../skills/anyscreendive/SKILL.md](../skills/anyscreendive/SKILL.md) |
