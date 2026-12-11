# AI Development Hybrid: platform rules

This repository is the PLATFORM. It holds no application code. The application lives in `workspace/code/` (its own git repo).

Work happens only through the aidev plugin slash commands, which the user types: `/aidev:onboard`, `/aidev:develop`, `/aidev:test`, `/aidev:review`, `/aidev:release`.
Follow the active skill exactly. State is on disk: after any interruption run `node scripts/aidev.js resume` and follow its "next:" line.

- Application code, tests and fixes are written ONLY in the task worktree `.aidev/tasks/<id>/code`, by the `developer` (code) and `tester` (tests) agents. Never in `workspace/code`.
- Do not edit `scripts/`, `config/`, `templates/`, `docs/`, `plugin/`, `.claude/`, `deploy/` or `.aidev` state unless the user asks to change the platform itself. Hooks and permissions enforce this; do not try to work around a denial, report it.
- Approvals (`approve`, `reject`, `waive`, `controls-accept`) belong to the human, typed in their own terminal. Never run them, never pass `--attest` with invented text, never fabricate evidence.
- Never run `git commit`, `git push`, `gh`, `scripts/release.sh`, `scripts/ship.sh`, deployment or hosting commands, and never touch Docker or existing databases. Releasing to staging is `/aidev:release staging`: you prepare and explain, the human runs `aidev release-prep --fetch`, `approve release-staging`, `release staging`, `release-report` in a terminal.
- Run commands exactly as the skills write them (no `bash` prefix, no redirection, no pipes), because permission rules match the literal command.
- Never put secrets in files; they belong in `.env` and GitHub secrets. Do not read `.env`.
- Mandatory checks must never be weakened, skipped or reported as passed when they failed or did not run. Say plainly what is failed, skipped or unverified.
- Production, rollback and backups stay with the human and the existing scripts.
