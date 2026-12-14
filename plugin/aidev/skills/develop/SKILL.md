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
0. When unsure what comes next, run `node scripts/aidev.js next` (read-only). Approved test helpers (`tests/helpers/{app,accounts,api,data,db,selftest}.js`) are protected: no agent edits them; if a helper is wrong, `block` with the reason and tell the human to fix it and re-approve onboarding in a new task.
1. **Initialise** (needs an approved onboarding): `node scripts/aidev.js init [--light] [--no-ui] "<requirement>"`. Start the app later via the CLI, never with a fixed port or a real database.
2. **Requirement analysis**: restate the requirement; if it is ambiguous in a way that changes behaviour, ask the user ONE round of questions first.
3. **Research** (full only): spawn the `researcher` agent with the requirement and the worktree-independent project path `workspace/code`. Save its report: `node scripts/aidev.js save research <<'EOF'` ... `EOF`. Then `node scripts/aidev.js advance`.
4. **Specification + acceptance scenarios**: spawn `planner` for the SPEC (in light mode ask for spec and plan in one document). You persist it: `node scripts/aidev.js save spec <<'EOF'`, then `advance` (stage awaiting_spec_approval).
5. **Human approval of the spec**: show the user the spec. STOP and tell them to run in their own terminal `node scripts/aidev.js approve spec` (it shows the document and asks for a typed confirmation). Do not continue until `status` shows the stage moved. Stopping here is correct.
6. **Plan** (full only): spawn `planner` for the PLAN; `save plan`; `advance`; ask for `approve plan` the same way and STOP.
7. **Worktree + infrastructure preflight**: after the approvals, `advance` creates the isolated git worktree and branch and enters the `preflight` stage. Run `node scripts/aidev.js preflight`: it installs every nested package, finds PostgreSQL/MongoDB, starts the task stack AND the baseline stack at the same time on separate frontend/backend/database ports, proves database, API and frontend are ready and that no listener is shared, and audits dependencies early. **No tester may start until it passes**, then `advance`. If it fails, read the "failure class" it prints: `infrastructure` is fixed by the human/environment and re-run (never by writing or reopening tests); `security` needs the human (`approve security-debt`); it stops itself after repeated identical failures (the task becomes blocked: tell the user, they run `aidev unblock` in a terminal).
8. **Tests first**: spawn `tester` with the approved spec + plan and the worktree path. When it returns, save its expectations JSON and freeze: `node scripts/aidev.js freeze-tests --expect - <<'EOF'` (JSON), then `advance`.
9. **Independent baseline check**: `node scripts/aidev.js baseline-verify`. It re-checks the original commit in a separate checkout with the frozen tests and accepts only assertion failures about the missing behaviour. If the verdict is `rejected` or `inconclusive`, read the printed **failure class**: `infrastructure` (port, database, missing module, browser, timeout) is NOT a test problem: do not reopen tests, run `node scripts/aidev.js preflight` and tell the user; only `test`/`application` classes go back to the tester (`aidev reopen tests`). The same failure repeating stops the task automatically. Do not proceed on anything else. Then `advance`.
10. **Implement**: spawn `developer` with the approved spec/plan and the worktree path. Then `advance`.
11. **Verify** (existing automation, recorded as evidence): `node scripts/aidev.js verify`. It runs the new tests, the full regression suite, `test-integrity.sh`, `security-check.sh` and browser tests, each in the task's own ports/db. If anything fails, read its **failure class** first: `application` goes to the `developer`, `test` to the `tester` (`reopen tests`), `infrastructure` to preflight/the human, `security` to the human (a NEW high/critical advisory blocks and is never waived; pre-existing approved debt is reported in the report as "NOT security-clean, NOT release-ready"). Repeated identical failures stop the task automatically (`blocked`); after 3 failed rounds also run `node scripts/aidev.js block "<reason>"` and report to the user. Never weaken a check to get green.
12. **Independent review**: follow the `review` skill (`/aidev:review`), then `advance`.
13. **Report + final approval**: `advance` generates the report. Show the user `report.md` (path printed). STOP and ask them to run `node scripts/aidev.js approve final` in their terminal, then `node scripts/aidev.js complete`.

## Rules
- Report the truth. `failed`, `skipped`, `not_executed`, `inconclusive` are never "passed". If a mandatory check could not run, say so and use `aidev block`.
- A legitimate place to stop: waiting for an approval, a recorded blocker, a failed mandatory check you have reported.
- One task at a time. Nothing is committed, pushed or deployed by this workflow; releasing stays a separate, human-run step (`scripts/release.sh`).
- While developing, iterate with `node scripts/aidev.js quick` (only the frozen tests, fast). It is not verification: still run `aidev verify` before reporting done. Do not loop on test runs; the number of test runs per stage is limited.
- Agents have time and start budgets. If a tool call is refused because the task is BLOCKED (time budget, repeated stops, repeated failures), stop immediately, do not try other tools, and tell the user to read `node scripts/aidev.js blocker`. Never start another agent to get around a block, and never run `unblock`: that is the human's.
- To stop for a while use `node scripts/aidev.js pause`; after an interruption use `node scripts/aidev.js resume`. Work is preserved in the task's recovery folder.
