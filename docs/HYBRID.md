# Hybrid layer: how it works and what it can and cannot enforce

AI decides and develops. Automation verifies and enforces. Humans approve.
This platform grew out of an earlier shell-only development system (its history is preserved here). The existing shell automation is unchanged in behaviour; a Claude Code plugin and a small Node CLI orchestrate it. Setup and daily use: `README.md` and `START-HERE.md`.

## Launch and use

```bash
cd <platform folder>
scripts/setup.sh                            # once
scripts/dev.sh                              # = claude --plugin-dir ./plugin/aidev          # session-only plugin load; nothing global is touched
/aidev:onboard <repo-url-or-local-git-path>  # loads + onboards the project, then YOU approve the discovered commands
/aidev:develop [--light] [--no-ui] <requirement>
/aidev:test      /aidev:review               # also callable on their own for the active task
```
Human steps are typed by you in a normal terminal (they need a TTY):
`node scripts/aidev.js approve onboarding|spec|plan|final`, then `node scripts/aidev.js complete`.
Status any time: `node scripts/aidev.js status`; after an interruption: `node scripts/aidev.js resume`.
Hooks and permissions live in `.claude/settings.json` (active for any session started in this folder, with or without the plugin).

## Workflow (stages are persisted in `.aidev/tasks/<id>/state.json`)
`created → research → spec → ⏸ spec approval → plan → ⏸ plan approval → tests (worktree created) → baseline → implement → verify → review → ⏸ final approval → completed`
`--light` skips the research and plan documents (one spec approval). Every mandatory check is identical in both.

* The planner is read-only; the **orchestrating skill persists** spec/plan/research with `aidev save`.
* **Baseline verification** (`aidev baseline-verify`): the tester's files are frozen and hashed; a *separate* checkout of the baseline commit gets exactly those files; they run through `scripts/run-tests.sh` in their own runtime namespace; every failure is classified. Only assertion failures about the missing behaviour count (`red_for_expected_reason`); ECONNREFUSED, missing module, syntax error, timeouts, browser launch errors etc. are `inconclusive`; a behaviour test that passes is `rejected`. The same hashed files are re-run after implementation; if they change, the baseline is invalid and must be redone.
* **Verify** (`aidev verify`): new tests, full regression, `test-integrity.sh`, `security-check.sh`, browser tests, control-file check. Each result is one of `passed | failed | skipped | not_executed | not_applicable | inconclusive`; only `passed` satisfies a mandatory check (`browser` may be `not_applicable` only if `--no-ui` was declared at init).
* **Gate** (`aidev gate`, enforced by `aidev complete`): every mandatory item passed, evidence fingerprint equals the current code, review approved for that same fingerprint, control files unchanged, final report approved by a human.
* Nothing in the workflow commits, pushes or deploys. `scripts/release.sh`, `deploy/`, backup/rollback remain untouched and human-run.

## Isolation
* Per task: git worktree + branch (`aidev/<id>`), app port, DB port, DB folder, logs, run state (`AIDEV_CODE_DIR/RUN_DIR/LOG_DIR`, `PORT`, `AIDEV_DB_PORT`, `AIDEV_DB_DIR` exported to the existing scripts via `lib.sh`). One active task at a time (parallel tasks deferred).
* `AIDEV_NO_DOTENV=1`: tasks never load `.env`; synthetic `*.example.test` values are exported. `aidev init` refuses a project whose START_CMD / clean / dump commands use fixed DB ports or paths (`isolationProblems`).
* Commands onboarding derived from a repository are untrusted until a human approves them (`aidev onboard-review` / `approve onboarding`); the approval is bound to a hash of the generated config. The onboarding model call runs with secrets removed from its environment and `.env`/key files unreadable.
* The baseline snapshot is a dangling commit of the loaded project's working state (the seeded test harness is uncommitted by design), created without touching any ref or index of the project.

## Enforcement levels (read this before trusting it)

| Control | Level |
|---|---|
| `aidev complete` refuses when the gate fails; gate re-hashes tests, control files and the code tree | **Enforced by code** for everything that goes through the CLI. Not tamper-proof: state/evidence are plain files owned by the same OS user; someone who edits them directly can forge a pass. |
| Edit/Write role + stage rules, protected paths (scripts, config, plugin, `.claude`, `.aidev` state, test controls, frozen tests) | **Enforced** for Claude Code's Edit/Write tools via a PreToolUse hook (blocks the call). The hook fails *open* on its own crash. |
| Bash command rules (no git mutation, no release/deploy/gh/sudo/docker, no inline `node -e`/`bash -c`, no writes to protected paths, subagents cannot drive `aidev`) | **Best-effort**: command *pattern* matching. A script file that does the forbidden thing can evade it. Detective backstops: control-file manifest hash, frozen-test hash, protected-file diff and `HEAD == baseSha` check at the gate. |
| `permissions` allow/deny in `.claude/settings.json` | Enforced by Claude Code for its own tools; Bash deny rules are prefix patterns (same limits as above). Node/Python/`npx` blanket allows were removed. |
| Subagent `tools:` lists (researcher/planner/reviewer have no Edit/Write/Bash) | Enforced by Claude Code for that subagent. Plugin agents cannot carry their own hooks/permissionMode, so role rules come from the project hook (uses the `agent_type` field). **Not** a security boundary against a determined actor. |
| Human approvals | `approve` needs a TTY and a typed phrase bound to the document hash; `--attest` records a chat-attested approval and is labelled as such in the report. Local approval files are **not tamper-proof**. Agents are blocked from running `approve` by the hook only. |
| Stop hook | Stage-aware and loop-safe: never blocks at approval/blocked/paused/planning stages or when `stop_hook_active`; at most two nudges per working stage; SubagentStop never blocks. |
| Real OS-level separation (sandbox with `bubblewrap`+`socat`, AppArmor profile, separate OS user owning approvals, managed settings, protected GitHub branches, signed approvals) | **Not implemented** (needs elevated permissions / out of scope for the local MVP). Proposed for later: see below. |

### Optional future proposal (not installed, needs review)
Managed settings (`/etc/claude-code/managed-settings.json`) forcing `sandbox.enabled`, `allowUnsandboxedCommands:false`, and the deny rules above so projects cannot loosen them; a separate OS user owning `.aidev/approvals`; branch protection on the new private GitHub repo with required checks. Not done: it affects other sessions and needs elevated rights.

## Known limits
* `agent_type` for role rules depends on Claude Code passing it in hook input; if absent the orchestrator rules apply (stricter).
* Playwright's non-Chromium browsers are not part of local verification (chromium only, the existing LOCAL_BROWSERS default).
* Only one task at a time; the test map (`tests/modules.json`) and mutation testing are untouched / deferred.

## Day 2 stabilization (what changed)

| Area | Change |
|---|---|
| Work preservation | `complete` exports `final.patch` + `recover.json`, proves it re-applies to a clean checkout of the base commit with an identical fingerprint, and refuses to complete otherwise. `cleanup`/`abort` also save it. `aidev recover <task> --into <dir>` rebuilds the change. |
| Hook enforcement evidence | Every PreToolUse decision is appended to `.aidev/tasks/<id>/hook-log.jsonl` with the real `agent_type`. Gate item `enforcement_active` fails unless the hook saw tool calls from `tester` and `developer`. `aidev selftest` checks the hook denies. |
| Hook failure | A crashing or unparsable hook now DENIES tool calls while a task is active (allows only with no active task). |
| Dependency audit | `security-check.sh` audits every manifest that has a lockfile, prints `AUDIT_SUMMARY ran=N skipped=M`. Skipped or nothing-audited gives status `skipped` (gate fails) unless a human runs `aidev waive security-audit "<reason>"`. A real finding is `failed` and cannot be waived. |
| Test race | `AIDEV_WORKERS=1` (task env) makes Playwright use one worker against the task's single database. |
| Onboarding | `aidev isolation-check` (generic rules: DB port/dir env vars, no literal ports, no docker, no fixed paths) feeds violations back into `onboard.sh`'s retry loop. No project-specific values anywhere. |
| Approvals | Terminal approvals are tested through a real pty (wrong phrase rejected; right phrase recorded as `tty`). |
| Skills | `/aidev:onboard` uses `scripts/load-project.sh` (local path or URL); `/aidev:develop` with no argument resumes the active task. |

## Remaining enforcement limits
- Hooks and permission rules are best-effort for Bash (pattern based); the detective gate (hashes, fingerprints, hook log) is the backstop. The agent and the user share one OS account, so nothing is tamper-proof.
- `hook-log.jsonl` is written by the same account; it proves the hook ran, not that it cannot be edited.
- Plugin subagents ignore frontmatter hooks/permissionMode; enforcement relies on project `.claude/settings.json`. Running without that project is unprotected.
- A headless run cannot prompt: any command not matching an allow rule is refused (we saw this; skills now say "run commands exactly as written").
- Sandboxing (`socat`/AppArmor) is not available without elevation, so agents are not OS-confined.
- Node must be 22 in the shell that launches Claude (Playwright needs 20+); the doctor warns.

## Staging release (Phase 3; reuses scripts/release.sh unchanged)
Flow: `/aidev:develop` -> final approval -> `aidev complete` (verified `final.patch`) -> `/aidev:release staging` -> human approval -> existing `release.sh staging` -> existing pipeline + Coolify auto-deploy (independent) -> `aidev release-report`.

| Command | Who | What |
|---|---|---|
| `aidev release-prep [task] [--fetch]` | orchestrator (no credentials) / human with `--fetch` | Checks: task completed, gate passed, final approval typed in a terminal and still valid, patch hash and fingerprint, platform controls unchanged, project on the staging branch at the task's start commit, no local-only commits, origin/main already in staging, no unrelated/staged changes, patch applies in a throw-away worktree and reproduces the verified fingerprint. Changes nothing. |
| `aidev approve release-staging [task]` | human, terminal only (`--attest` refused) | Approval bound to the exact request (patch, files, harness blobs, base, staging tip, message). |
| `aidev release staging [task]` | human, terminal only | Re-fetches, rebuilds the request, requires the approval to match, typed `RELEASE <hash>`. Commits the harness/workflow SEPARATELY (explicit paths), temporarily excludes carried-over install artefacts, applies the patch, checks the file list and fingerprint, then runs `scripts/release.sh staging` (its gate is never skipped) with a temporary `pre-push` guard that refuses any push that is not the approved commits on the approved remote tip (no merges, no other ref). Every step is journalled. |
| `aidev release staging --recover` | human | Restores the checkout after a failure or kill (or reports that the push did happen). |
| `aidev release-report [task] [--wait N]` | human (uses `gh`) | CI per workflow, deploy-staging job, staging tests, and the commit the staging health endpoint reports. SUCCESS only if all pass and the commit equals the pushed one. A different, older, or unreported commit is never success; a missing health commit is "unverified" with a proposed fix. Notes "DEPLOYED WITH CI FAILED/PENDING" because Coolify deploys independently (accepted MVP limit). |

Limits: the guard narrows but cannot close the race between the guard's remote check and the push itself; it is also replaced by the project's own `core.hooksPath` hooks for that one push. Local tests use a bare origin, stub gates, a stub `gh` and a local health server: they do not prove real GitHub Actions or Coolify behaviour.

## Reliability layer (P0)
**Preflight.** A new stage between plan approval and tests. `aidev preflight` checks Node version, isolation rules, six distinct free ports, database tools, dependencies for task and baseline, the security baseline, then starts both stacks together and verifies database, API, frontend, process ownership and that task and baseline share nothing. Evidence is `evidence/preflight.json`, bound to a fingerprint; `advance` and the completion gate refuse without current evidence. Tester agents cannot start before it passes.

**Ports and environment.** `PORT`, `AIDEV_FRONTEND_PORT`, `AIDEV_BACKEND_PORT`, `AIDEV_DB_PORT`, `AIDEV_DB_DIR`, `AIDEV_RUNTIME`. Database variables inherited from the shell are removed from task environments.

**Tool discovery.** `scripts/tools.sh` appends known PostgreSQL/MongoDB folders to PATH (never replaces it). Project env files cannot set `PATH`, `HOME`, `LD_*` or `NODE_OPTIONS`.

**Failure classes and budget.** `scripts/aidev-classify.js` assigns infrastructure, application, test, security or unknown with a stable signature. The same infrastructure failure twice, the same other failure three times, or six infrastructure failures in total stops the task (auto-block).

**Security debt.** `scripts/aidev-audit.js` separates pre-existing from new advisories. Approved debt allows local work only; the report marks it not clean and release-prep refuses it. New high/critical advisories block. Without a baseline the original strict audit runs. Staging checks are unchanged.

### Known P0 limitations
- Test fixtures are MERN-shaped but use plain Node HTTP (offline); real React/Express stacks are not exercised.
- Database discovery covers PostgreSQL and MongoDB; Redis and MySQL variables are only scrubbed from the environment.
- The dependency audit covers npm projects only (yarn, pnpm and Python audits are not implemented).
- Agent execution timeouts, retry and token limits, baseline-checkout reuse and pause/resume are not part of P0.
- The cause of repeated `subagent-stop` events is not yet identified.
- Hooks and approvals raise the cost of mistakes; they are not tamper-proof against a determined local user.
