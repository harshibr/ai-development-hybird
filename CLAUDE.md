# AI Development System: server rules

This is a reusable development server. It holds NO project code itself.

- `workspace/code/`   the active project (git clone). Its tests live inside it, in `tests/` (committed and pushed with the code).
- `scripts/`, `deploy/`, `config/`, `templates/`  server tooling. Do not modify unless the user asks to change the server itself.

When working on the loaded project, follow `workspace/code/CLAUDE.local.md` (generated from `docs/project-rules.md`):
implement in `workspace/code`, add tests in `workspace/code/tests`, run `scripts/run-tests.sh related --scope <module>` until it passes (the full suite runs on GitHub after the push),
run `scripts/security-check.sh`, then stop and report. NOTHING is pushed automatically.
Push only when the developer says so: "push to staging" -> `scripts/release.sh staging`, "move to production" -> `scripts/release.sh production`,
"push to both" -> `scripts/release.sh both`. Rollbacks: `scripts/release.sh rollback ...` (preview first, `--yes` only after the developer agrees).
Never run git commit/push yourself. Never put secrets in files; they belong in `.env`.
On request only: "explore staging" -> `scripts/explore.sh --target staging`; "fix the red run" -> `scripts/repair.sh` (then fix locally, never push).
