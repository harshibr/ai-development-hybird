---
name: test
description: Run the complete verification for the active task (new tests, regression, test integrity, security, browser) using the existing scripts and record the evidence. Use after implementation or when asked whether the work is verified.
disable-model-invocation: true
allowed-tools: Read Grep Glob Bash(node scripts/aidev.js *) Bash(scripts/run-tests.sh *) Bash(scripts/app.sh *)
---
# Verify the active task

1. `node scripts/aidev.js status` to confirm the stage (implement or verify).
2. `node scripts/aidev.js verify`. It reuses, inside the task's worktree and runtime namespace: `scripts/run-tests.sh` (new tests, then full suite, with a machine-readable result), `scripts/test-integrity.sh`, `scripts/security-check.sh`, and the Playwright browser tests.
3. Read the printed table. Statuses are `passed`, `failed`, `skipped`, `not_executed`, `not_applicable`, `inconclusive`. Only `passed` counts (and `not_applicable` for browser when `--no-ui` was declared at init). Evidence, commands, exit codes and logs are under `.aidev/tasks/<id>/evidence` and `logs`.
4. Failure: summarise which check failed and why, from the logs. Do not edit tests to make it pass. Hand failures to the developer agent (or reopen tests if a test is wrong).
5. For a quick developer loop only, `node scripts/aidev.js exec -- scripts/run-tests.sh focus aidev --files <spec>` is fine; it is NOT verification.
