## Summary

- What changed and why?

## Checklist

- [ ] Zero manual edits inside `skydive/upstream/`
- [ ] `bash scripts/repo-lint.sh --hermetic` and `bash scripts/repo-lint.sh --tools` pass
- [ ] `node scripts/leak-check.mjs` and `node scripts/check-cli-skill-sync.mjs` pass
- [ ] `npm run typecheck && npm run build && npm test` pass
- [ ] `skydive/.venv/bin/ruff check --config ruff.toml skydive/skydive_ext skydive/tests` and `pytest` pass
- [ ] Real runtime/device or visual verification completed where applicable
- [ ] `skills/anyscreendive/SKILL.md` updated if CLI subcommands, exit codes, or `interactionMode` changed
