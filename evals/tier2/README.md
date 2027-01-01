# Tier-2 Exploratory Real-World Benchmark Catalog

This directory tracks **optional public real-world complex sites and open-source web applications** used for exploratory robustness testing beyond the deterministic local Tier-1 suites (`evals/chrome/`, `evals/vnc/`, `evals/android/`).

- **Strictly separated from CI**: `node evals/run-eval.mjs --validate-only` only checks JSON syntax of [`suites.json`](./suites.json) and never opens external URLs.
- **No credentials or proprietary sites**: Every target is a public read-only documentation or demo site.
- **Suggested checks**: Portal dropdowns (`mousedown.buttons === 1` + `document.hasFocus()`), virtualized wide sticky tables, Shadow DOM / iframe sandboxes, non-default viewports (`1600x960`, `1280x800`), and non-delayed click latency `< 2,500 ms`.
