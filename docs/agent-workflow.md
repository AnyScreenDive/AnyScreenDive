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
3. **Model-First general capability, never scenario patchwork**: Evolution moves forward strictly by fixing objective physical/contract bugs (perception, input, observability, telemetry), adding high-leverage cross-platform primitives, and validating on real-world benchmarks (`webarena-shopping-admin` + `appsim`).

---

## 2. Priority Order When Choosing What to Build or Fix

When proposing or implementing changes, follow this priority ladder:

1. **Deterministic Physical & Contract Fidelity (Highest Priority)**: Broken eyes (clipped/stale frames, coordinate mismatch), broken hands (missing standard keys, broken `clear_text`, swallowed `/input` errors), or broken feedback loops (lost observations, duplicated ledger, false write-locks, missing CSS theme tokens).
2. **General Cross-Platform Primitives**: Only add a new tool or primitive when it passes all three criteria in [docs/engine-evolution-constitution.md](engine-evolution-constitution.md) (works across 10+ unfamiliar sites/apps, cannot be done reliably in 1–2 steps with existing primitives, returns objective facts with zero business heuristics).
3. **Deterministic Benchmark & E2E Hardening**: Keep `evals/` clean-machine reproducible, blacklist-audited, dual-track scored (`SR` / `MechanismPass` isolated from 100-point health & red lines), and free of host-specific scratch paths.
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

### 3.4 Real Verification & Test Hygiene Discipline
- Never claim completion from typecheck or unit tests alone when compiled artifacts or cross-layer wiring changed.
- Check file LOC (`< 1,000` hard, `< 600` soft target) so `scripts/repo-lint.sh` stays clean.
- **Avoid test-file sprawl & grab-bag batch suites**: Prefer appending focused contract cases to the existing domain test file rather than creating a new test file per task/PR/iteration (never pack unrelated fixes into a batch grab-bag file like `test_a_b_and_c.py`). Keep each package's total test LOC within the **35% soft ceiling** of its production LOC (`docs/development-standards.md` §7), and never assert natural-language prompt wording.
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
