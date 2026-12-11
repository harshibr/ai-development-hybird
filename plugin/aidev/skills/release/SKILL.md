---
name: release
description: Prepare and report a STAGING release of a completed, verified aidev task using the existing release.sh. Use after a task is completed and the user wants it on staging.
disable-model-invocation: true
argument-hint: "staging [task-id]"
allowed-tools: Read Grep Glob Bash(node scripts/aidev.js release-prep *) Bash(node scripts/aidev.js status)
---
# Release a verified task to staging (reuses scripts/release.sh)

Run every command EXACTLY as written (no `bash` prefix, no redirection). You prepare and explain; the HUMAN approves, pushes and reads GitHub. You never run `release`, `release-report`, `approve`, `git push`, `gh`, or `scripts/release.sh`, and you never touch deployment credentials.

Only `staging` is supported. Production and rollback stay with the human and `scripts/release.sh`.

1. Run `node scripts/aidev.js release-prep $ARGUMENTS` (drop the word `staging` if the CLI complains; pass only a task id). It changes nothing in the project. If it prints NOT RELEASABLE, show every reason and stop: do not try to work around them (a changed staging tip, a dirty checkout, a modified patch or a failed check each need a human decision or a fresh verified task).
2. If it is ready, show the user the request it printed (task, message, patch files, the separate harness commit, carried-over files that will NOT be released).
3. Tell the user to run, in their own terminal (these use their git/GitHub login):
   - `node scripts/aidev.js release-prep <task> --fetch`  (refreshes the staging tip; repeat step 1 if anything changed)
   - `node scripts/aidev.js approve release-staging <task>`
   - `node scripts/aidev.js release staging <task>`  (commits the harness separately, applies the verified patch, runs the existing release.sh with its gate, pushes only the approved commit)
   - then `node scripts/aidev.js release-report <task> --wait 20`
   If a release was interrupted: `node scripts/aidev.js release staging <task> --recover`.
4. When the user shows you `.aidev/tasks/<task>/release/report.md`, summarise it truthfully. GitHub Actions and Coolify run independently, so a pushed commit is not a working deployment. Only OVERALL: SUCCESS means CI, the deploy job, the staging tests and the exact deployed commit all passed. Report pending, failed, skipped and unverified items as such, and never describe a different deployed commit as success.
