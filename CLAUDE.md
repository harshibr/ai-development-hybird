# AI Development System: server rules

This is a reusable development server. It holds NO project code itself.

- `workspace/code/`   the active project (git clone). Its tests live inside it, in `tests/` (committed and pushed with the code).
- `scripts/`, `deploy/`, `config/`, `templates/`  server tooling. Do not modify unless the user asks to change the server itself.

When working on the loaded project, follow `workspace/code/CLAUDE.local.md` (generated from `docs/project-rules.md`):
implement in `workspace/code`, add tests in `workspace/code/tests`, run `scripts/run-tests.sh all` until it passes,
run `scripts/security-check.sh`, then stop. A Stop hook runs the gate and ships to GitHub automatically.
Never commit or push yourself. Never put secrets in files; they belong in `.env`.
