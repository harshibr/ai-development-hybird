---
name: develop
description: Master spec-driven development workflow. Takes a feature requirement through research, specification, human approval, isolated worktree, test-first development with independent baseline verification, implementation, verification, independent review and a final report. Use for any feature or fix on the loaded project.
disable-model-invocation: true
argument-hint: "[--light] [--no-ui] <requirement>"
allowed-tools: Read Grep Glob Agent Bash(node scripts/aidev.js *) Bash(scripts/app.sh *) Bash(scripts/run-tests.sh *)
---
# Development workflow (orchestrator)

You orchestrate. Subagents think and write; `node scripts/aidev.js` (the CLI, "aidev") records state and verifies. **Never** commit, push, deploy, edit `scripts/`, `config/`, `plugin/`, `.claude/`, or write approval records. You cannot mark a task complete: `aidev complete` refuses unless the gate passes, and the human approves.

State lives on disk, so after any interruption start with `node scripts/aidev.js resume` and follow its "next:" line. `node scripts/aidev.js status` always tells the current stage and what comes next.

Workflows: **full** (default) or **light** (`--light`: no separate research or plan document, one spec approval). Both run every mandatory check: approval, worktree isolation, test-first baseline, new tests, regression, test integrity, security, browser (unless `--no-ui` was declared), independent review, final approval.

## Steps
0. **No requirement given** (`/aidev:develop` alone): run `node scripts/aidev.js resume`, tell the user the stage and the "next:" line, and continue from there. If no task is active, ask for the requirement.
1. **Initialise** (needs an approved onboarding): `node scripts/aidev.js init [--light] [--no-ui] "<requirement>"`. Start the app later via the CLI, never with a fixed port or a real database.
2. **Requirement analysis**: restate the requirement; if it is ambiguous in a way that changes behaviour, ask the user ONE round of questions first.
3. **Research** (full only): spawn the `researcher` agent with the requirement and the worktree-independent project path `workspace/code`. Save its report: `node scripts/aidev.js save research <<'EOF'` ... `EOF`. Then `node scripts/aidev.js advance`.
4. **Specification + acceptance scenarios**: spawn `planner` for the SPEC (in light mode ask for spec and plan in one document). You persist it: `node scripts/aidev.js save spec <<'EOF'`, then `advance` (stage awaiting_spec_approval).
5. **Human approval of the spec**: show the user the spec. STOP and tell them to run in their own terminal `node scripts/aidev.js approve spec` (it shows the document and asks for a typed confirmation). Do not continue until `status` shows the stage moved. Stopping here is correct.
6. **Plan** (full only): spawn `planner` for the PLAN; `save plan`; `advance`; ask for `approve plan` the same way and STOP.
7. **Worktree**: entering the `tests` stage creates the isolated git worktree and branch automatically (`advance`). Note the path printed.
8. **Tests first**: spawn `tester` with the approved spec + plan and the worktree path. When it returns, save its expectations JSON and freeze: `node scripts/aidev.js freeze-tests --expect - <<'EOF'` (JSON), then `advance`.
9. **Independent baseline check**: `node scripts/aidev.js baseline-verify`. It re-checks the original commit in a separate checkout with the frozen tests and accepts only assertion failures about the missing behaviour. If the verdict is `rejected` or `inconclusive`, read the reasons, send the tester back (`aidev reopen tests`), and repeat. Do not proceed on anything else. Then `advance`.
10. **Implement**: spawn `developer` with the approved spec/plan and the worktree path. Then `advance`.
11. **Verify** (existing automation, recorded as evidence): `node scripts/aidev.js verify`. It runs the new tests, the full regression suite, `test-integrity.sh`, `security-check.sh` and browser tests, each in the task's own ports/db. If anything fails, send the failure details to the `developer` (or the `tester` via `reopen tests` if a test is wrong), then verify again. After 3 failed rounds run `node scripts/aidev.js block "<reason>"` and report to the user. Never weaken a check to get green.
12. **Independent review**: follow the `review` skill (`/aidev:review`), then `advance`.
13. **Report + final approval**: `advance` generates the report. Show the user `report.md` (path printed). STOP and ask them to run `node scripts/aidev.js approve final` in their terminal, then `node scripts/aidev.js complete`.

## Rules
- Report the truth. `failed`, `skipped`, `not_executed`, `inconclusive` are never "passed". If a mandatory check could not run, say so and use `aidev block`.
- A legitimate place to stop: waiting for an approval, a recorded blocker, a failed mandatory check you have reported.
- One task at a time. Nothing is committed, pushed or deployed by this workflow; releasing stays a separate, human-run step (`scripts/release.sh`).
