# Contributing to AnyScreenDive

Thank you for contributing! Please review [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md), and [docs/development-standards.md](docs/development-standards.md) before opening a pull request.

## Local Setup

```bash
npm run setup
npm run build
python3.12 -m venv skydive/.venv
skydive/.venv/bin/pip install --no-deps -e skydive/upstream
skydive/.venv/bin/pip install -e "skydive[dev]"
```

## Before Submitting a PR

1. Never edit files inside `skydive/upstream/` (tracked via `git subtree`). Put all extensions in `skydive/skydive_ext/`.
2. Keep source files under 1,000 LOC (600 soft target) and follow permissive license rules (`MIT`, `Apache-2.0`, `BSD`, `ISC`).
3. Sync `skills/anyscreendive/SKILL.md` whenever CLI subcommands, exit codes, or `interactionMode` change.
4. Run all required checks:

```bash
bash scripts/repo-lint.sh --check-upstream
bash scripts/repo-lint.sh --hermetic
bash scripts/repo-lint.sh --tools
node scripts/leak-check.mjs
node scripts/check-cli-skill-sync.mjs
npm run typecheck && npm run build && npm test
skydive/.venv/bin/ruff check --config ruff.toml skydive/skydive_ext skydive/tests
skydive/.venv/bin/pytest skydive/tests
```

5. Do not commit secrets, private IPs, `node_modules`, `dist/`, or runtime data files.
