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

## Reliability layer (P1)
**What is enforced and what is only monitored.** Claude Code hooks cannot kill a running subagent. So aidev does the following and says exactly that:

| Control | Kind | How |
|---|---|---|
| Per-role agent time budget (execution profile, below) | **Hard, at task level** | On the call that crosses the limit the task is **blocked**; every tool call that could change anything is refused for every agent; new agents are refused; inside a subagent the hook also returns `continue:false` (documented: ends that subagent's turn). The agent process itself is not terminated by aidev. Warning at 80% (`AIDEV_AGENT_WARN_PCT`). |
| Agent turn limit (`maxTurns` in each agent file) | **Hard, enforced by Claude Code** | Static values in `plugin/aidev/agents/*.md`. |
| Agent starts per role per stage (light 3, full 6) | Hard (task blocked, next start refused) | Counted from `SubagentStart`. No agent is ever restarted automatically. |
| Test runs per stage (light 6, full 30) | Hard (task blocked), warning at 80% | Counts `run-tests.sh` and `aidev quick` started by agents. P0 failure budgets still apply. |
| Tokens | **Monitoring** (optional post-hoc stop with `AIDEV_AGENT_TOKEN_LIMIT`) | Read from the subagent transcript when it stops (`aidev usage`). Claude Code exposes no live per-agent token cap to hooks, and the transcript format is not a documented contract, so the figure is an estimate, not billing. |

**Execution profiles.** The task's mode picks the profile: `light` (small changes, bug fixes) or `full`.

| | researcher | planner | tester | developer | reviewer | agent starts / role / stage | test runs / stage |
|---|---|---|---|---|---|---|---|
| light | 5 min | 5 min | 10 min | 15 min | 5 min | 3 | 6 |
| full | 20 min | 20 min | 45 min | 60 min | 30 min | 6 | 30 |

Overrides, highest precedence first, each from the environment and then from the project's config (`config/project.env` or `config/projects/<key>.env`); an invalid value falls through to the next source: `AIDEV_LIGHT_AGENT_TIMEOUT_<ROLE>_S` / `AIDEV_FULL_AGENT_TIMEOUT_<ROLE>_S`, then `AIDEV_AGENT_TIMEOUT_<ROLE>_S`, then `AIDEV_AGENT_TIMEOUT_S` (all roles), then the profile default. Likewise `AIDEV_LIGHT_AGENT_RUNS_MAX` / `AIDEV_FULL_AGENT_RUNS_MAX` / `AIDEV_AGENT_RUNS_MAX` and `AIDEV_LIGHT_TEST_RUNS_MAX` / `AIDEV_FULL_TEST_RUNS_MAX` / `AIDEV_TEST_RUNS_MAX`. The P0 repeated-failure budgets are independent of the profile.

**A human can extend a budget; nobody can waive a gate.** In a terminal: `node scripts/aidev.js extend time <role> <1-120 minutes>`, `extend runs <role> <1-5>`, `extend tests <1-20>`. It applies to the current stage only, needs a TTY (agents are denied `extend` and `unblock`), is recorded in the task log, and changes a budget, never a verification gate. If the task is already blocked, `unblock` is still required.

**Time accounting: measured, estimated, enforced.**
- *Measured*: a run bounded by two real events (`SubagentStart` to `SubagentStop`), or ended by a confirmed human wait, pause or block. A long tool call inside it is counted in full: a silent hour is an hour of execution.
- *Estimated*: the start was never seen (the first tool call stands in), or the end was never seen (the next `SubagentStart` for that role closes the old run at its last observed event). Estimated time counts against the budget too; `aidev usage` shows both numbers.
- *Excluded*: from the moment it began, a human approval wait (stage entry time from the task log), a pause, or a block. There is no idle-gap exclusion any more.
- *Enforced*: only when a hook runs (a tool call, a start or a stop). If an agent is silent for a long time and then calls a tool, the block comes then and the report says how many minutes after the limit it was noticed. aidev cannot interrupt a tool call that is already running.

**Blocked means blocked.** While `st.blocked` is set: `advance`, `save`, `freeze-tests`, `baseline-verify`, `verify`, `preflight`, `quick`, `complete`, `rework` and `reopen` refuse; a human clears an automatic block with `node scripts/aidev.js unblock` in a terminal, which grants one fresh budget for the blocked role and is recorded. `aidev resume` first verifies the worktree, frozen tests and control files.

**Blocker reports.** Every block (manual, P0 failure budget, timeout, retry/test caps, loop) writes `evidence/blocker.md` and `blocker.json` (reason, stage, class, what was tried, evidence files, recovery snapshot, numbered recovery steps) and archives it under `evidence/blockers/`. Read it with `aidev blocker`; `aidev status` points to it.

**Pause, resume, recovery.** `aidev pause` refuses while a step is running, saves a recovery snapshot (tracked and untracked changes as a patch plus a manifest with fingerprints) under `recovery/`, and stops only processes whose run folders belong to the task. `aidev snapshot` takes one by hand. `aidev resume` takes a snapshot first if a step was interrupted, refuses to resume if frozen tests or control files changed, keeps files changed meanwhile and tells you the evidence for them is stale. `aidev recover <task> --into <dir> --recovery` rebuilds the work on a clean checkout of the original commit and compares the fingerprint. Nothing is ever deleted silently.

**Repeated `subagent-stop` events (investigation).** In the Karya task log 50 of 58 `SubagentStop` events had an empty agent type and arrived about 31 s apart while the typed tester kept making tool calls in between. Claude Code documents that its own internal agents (prompt suggestions, `/btw` side questions) also fire `SubagentStop` with an empty type. That fits the evidence but the 31 s cadence itself is not documented, so it is a likely cause, not a proven one. These events are now counted (`aidev usage`) and ignored; they no longer rewrite `state.json`. Only a *typed* agent that stops `AIDEV_SUBAGENT_LOOP_N` (6) times in a row, each within `AIDEV_SUBAGENT_LOOP_S` (180 s), with no tool call by anyone in between, blocks the task. Normal workflows where agents finish after doing work never match.

**Baseline reuse.** The original-commit checkout and its packages are kept between `baseline-verify` runs (`baseline-env.json`) and reused only if all of these hold: same commit, `git status` clean outside the tests folder, same dependency manifests and lockfiles fingerprint, packages present, same install/start/tests configuration and Node version. On reuse the tests folder is restored from the commit and re-copied from the frozen set, and the database and runtime state of the baseline are reset (only the install caches survive). Task and baseline keep separate ports, databases and run folders. `AIDEV_BASELINE_REUSE=0` turns it off; `aidev cleanup`/`abort` remove it. Evidence records `baseEnv.reused` and the reasons for a rebuild.

**Faster light mode.** `aidev quick` runs only the frozen spec files in the task runtime for development iterations. It writes `evidence/quick-summary.json` marked `notVerificationEvidence`; it never satisfies a gate. `aidev verify`, the independent baseline check, regression, integrity, security, review and every approval are unchanged. Subagents may run `quick`, `usage` and `blocker`.

## Approval usability and project test helpers (P2)

**Approval channel spike (conclusion).** Claude Code 2.1.160 and the VS Code extension binary 2.1.345 were tested headless and interactively, in every permission mode, with hooks `ask`, `permissions.ask`, `UserPromptSubmit` and command rewriting, and with subagents. In headless runs the `ask` never prompts; interactively it does, but a model-launched child `claude -p --permission-prompt-tool <script>` answers it programmatically and the gated command runs with no human. `UserPromptSubmit` carries no human/non-human field; a rewritten command's secret reappears in hook inputs and transcripts. So terminal-typed approvals stay the only method; click-based/same-session approval is not implemented. (The VS Code chat-panel UI itself could not be exercised from this environment.)

**Added.** `aidev next`; argument-less `aidev approve` (one pending: present it and require the typed phrase; none: say so; several: refuse to choose); `.vscode/tasks.json` (`AIDEV: approve pending`, `AIDEV: what is next`; protected from agents); declarative project test helpers for PostgreSQL and MongoDB (`templates/tests/helpers/{app,accounts,api,data,db,selftest}.js`, `aidev helpers-render|helpers-install|helpers-check`, `scripts/onboard-helpers.sh`); the helper content in the onboarding hash; a `helpers` preflight step; a mandatory `helpers_integrity` gate item; helper paths in `PROTECTED_IN_CODE` and the hook; classifier codes `helpers_*` and a what/why/do/command explanation for existing failure codes. Detail: `docs/ONBOARDING.md`.

**Same-user trust boundary.** Everything the platform protects (state, approvals, helpers, the hook) is a file owned by the same operating-system user that runs the agents' shell. The hook refuses an agent's tool calls, and the typed phrase needs a TTY, but a determined process of that user can do what the user can. P2 does not change that and does not claim to; it narrows what an agent can do by accident or by prompt and makes every change to approved content visible (hash) and fatal to the gate.

### Known P2 limitations
- Helper validation needs the project to create its users table/collection itself (migration/start command) and, for the auth checks, the API routes configured in `helpers/app.js`; it validates login only through the API, not through the browser. A UI-only login is not validated.
- `data.js` describes one users table/collection; other entities, multi-table seeds, fixtures with relations or password hashing seeded directly in the database are not generated. Seed rows should carry only plain required columns.
- Only PostgreSQL and MongoDB. The ownership proof asks the live server where its data lives; a database server that cannot report that is refused, never trusted.
- If the project's own code deviates from `${AIDEV_DB_PORT}`/`${AIDEV_DB_DIR}` in `START_CMD`, helpers refuse to run; they never fall back to a URL from the environment.
- The helper protection regex assumes the tests folder is named `tests/` (as the existing protected paths do); the onboarding hash and gate use the configured `TESTS_SUBDIR`.
- Projects with PostgreSQL or MongoDB executables outside PATH are found through the platform tool discovery for the app start; `db.js` looks in `AIDEV_PG_BIN`, `AIDEV_MONGO_BIN`, PATH and `/usr/lib/postgresql/*/bin` only.
- The VS Code task and `approve` do not work without a real terminal; the VS Code chat panel was not tested as an approval channel.

### Known P0 limitations
- Test fixtures are MERN-shaped but use plain Node HTTP (offline); real React/Express stacks are not exercised.
- Database discovery covers PostgreSQL and MongoDB; Redis and MySQL variables are only scrubbed from the environment.
- The dependency audit covers npm projects only (yarn, pnpm and Python audits are not implemented).
- Agent execution timeouts, retry and token limits, baseline-checkout reuse and pause/resume are not part of P0.
- The cause of repeated `subagent-stop` events is not yet identified.
- Hooks and approvals raise the cost of mistakes; they are not tamper-proof against a determined local user.

### Known P1 limitations
- A hook cannot terminate a running agent; the task is blocked and tool calls are refused. An agent that never calls a tool is not stopped by aidev.
- Token figures come from transcripts after an agent stops; there is no live cap.
- The cause of the untyped `SubagentStop` cadence is documented-plausible, not proven.
- Time budgets are enforced only when a hook runs, so an overrun is noticed late (and reported as such). Estimated time is a lower-confidence figure.
- Baseline reuse is skipped whenever the baseline code run leaves untracked files outside ignored paths.

### Benchmark: what it does and does not show
`test/bench/light-bench.js` compares the platform before (`cf0e146`) and after P1 on a disposable fixture: a real PostgreSQL or `mongod`, nested npm packages, the real `aidev` CLI, preflight then five `baseline-verify` runs. It showed `baseline-verify` falling from about 10.3 s to about 1.4-1.6 s per run and preflight unchanged, **with a synthetic 4 s `postinstall` per package** (`--install-ms 4000`). Without that delay the fixture's own install takes milliseconds and no gain was measurable: the remaining cost is starting the database, which is deliberately reset every run. Limits: the browser test runner is replaced by a stub (install, start, write a result, stop); there is no real Playwright run, so the effect of `aidev quick` (skipping the full regression while iterating) is **not measured**; one machine, three repetitions per fixture, medians reported; the install cost is chosen by the benchmark, so the absolute savings on a real project depend on its real install time and on how often baseline-verify is repeated (11 times in the Karya task).
