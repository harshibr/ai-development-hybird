# AI Development Hybrid

A reusable, spec-driven AI development and testing platform for ONE application repository at a time.

> **AI decides and develops. Automation verifies and enforces. Humans approve.**

You describe a requirement in Claude Code. Specialised agents research, specify, write tests first, implement and review it; the platform's
scripts independently verify it (tests, regression, security audit, integrity, browser tests) in an isolated worktree with its own ports and
database; **you** approve each gate by typing in your own terminal; then the verified change is released to staging through the existing
`scripts/release.sh`, GitHub Actions and your hosting (for example Coolify auto-deploy).

```
 you ──► Claude Code + aidev plugin ──► agents (researcher, planner, tester, developer, reviewer)
              │                                   │ hooks + permissions restrict what each may do
              ▼                                   ▼
        aidev CLI (state, gates, approvals) ──► existing scripts (run-tests, security-check, test-integrity, release, ...)
              │
              ▼ after YOUR approvals, in YOUR terminal
   release.sh staging ──► GitHub Actions (tests) ┐   independent of each other:
                         └► host auto-deploy ────┘   release-report states what really happened
```

## Requirements
| Need | Version / note |
|---|---|
| Linux or macOS, bash, curl, `ss` | |
| git | 2.31 or newer |
| Node.js + npm | **22 recommended**; 20 and 21 work with a warning; anything older is rejected. With nvm: `nvm install 22 && nvm alias default 22` |
| Python 3 | 3.9 or newer |
| Claude Code | 2.1 or newer (plugin tested with 2.1.160), logged in (`claude`, then `/login`) |
| GitHub CLI `gh` | logged in (`gh auth login`); needed for releasing and reports |
| Playwright browsers | downloaded automatically on the first test run. On a fresh Ubuntu run once, as an administrator: `sudo npx playwright install-deps` (system libraries) |
| Databases / services | whatever the application needs; onboarding decides and runs them as disposable local processes. Docker is optional |

## Install and launch
```bash
git clone <your-platform-repo-url> ai-dev-hybrid && cd ai-dev-hybrid
scripts/setup.sh      # checks tools and versions, creates .env, fixes permissions, validates the plugin, runs the hook self-test
scripts/doctor.sh     # full health check; every problem comes with its fix
scripts/dev.sh        # opens Claude Code with the hybrid plugin loaded (same as: claude --plugin-dir ./plugin/aidev)
```
Always start Claude from this folder, so the project's `.claude/settings.json` (permissions and hooks) applies.
Application repositories are cloned into `workspace/code` (git-ignored). Runtime state lives in `.aidev/`, `config/generated.env`,
`config/projects/` and `logs/` (all git-ignored). Nothing of the application or its state is ever committed to this platform repository.

## The workflow (inside Claude Code)
| Step | You type | What happens |
|---|---|---|
| 1. Onboard | `/aidev:onboard <repo-url or local git path>` | Loads the application, Claude derives install/start/test commands, they are checked for task isolation (disposable DB on `$AIDEV_DB_PORT`/`$AIDEV_DB_DIR`, app on `$PORT`, no fixed ports/paths, no docker) and proven by starting the app and running the API tests. **You approve the commands in your terminal:** `node scripts/aidev.js approve onboarding` |
| 2. Develop | `/aidev:develop <requirement>` | Full mode (below). `--light` for small changes, `--no-ui` when no browser test applies. `/aidev:develop` alone resumes the active task |
| 3a. Preflight | automatic | after the plan approval, `node scripts/aidev.js preflight` creates the worktree, installs dependencies, finds PostgreSQL/MongoDB tools, starts task and baseline stacks on separate ports and proves they are healthy and separate **before** any tester agent starts. Repeated infrastructure failures stop the task |
| 3. Approve | in your terminal | `node scripts/aidev.js approve spec` (and `plan` in full mode). Each shows the document and needs a typed phrase |
| 4. Verify | automatic | tests-first baseline check on the original commit, implementation, `aidev verify`, independent review (with rework rounds if the reviewer finds problems) |
| 5. Final | in your terminal | read `.aidev/tasks/<id>/report.md`, then `node scripts/aidev.js approve final` and `node scripts/aidev.js complete` |
| 6. Release | `/aidev:release staging` | see below |

**Full mode** (default): research, spec, *your approval*, plan, *your approval*, isolated worktree, tests first, independent baseline check
(tests must fail for the right reason on the original code), implementation, verification, review, report, *your final approval*.
**Light mode** (`--light`): no research and no separate plan; one spec+plan document and one approval. All mandatory checks still run.

Mandatory checks that cannot be skipped: spec/plan approval, worktree isolation, baseline red for the expected reason, tests unchanged since the
baseline, new tests, regression, test integrity, security (secret scan **and** dependency audit: a skipped or failed audit blocks), browser tests
(unless declared `--no-ui`), control files intact, enforcement hook active, independent review. `aidev gate` shows the state at any time.

**Completion and recovery.** `aidev complete` exports `final.patch` and proves it re-applies to a clean checkout of the original commit
with an identical fingerprint. Nothing is ever committed by the agents. `aidev recover <task> --into <dir>` rebuilds the finished change;
`aidev resume` continues after an interruption; `aidev abort`, `aidev cleanup`, `aidev rework`, `aidev reopen` exist for the rest.

## Release to staging
```bash
# in Claude Code:   /aidev:release staging            (prepares and explains; changes nothing)
# in YOUR terminal (uses your git and GitHub login; agents are blocked from all of this):
node scripts/aidev.js release-prep <task> --fetch      # refresh the staging tip, re-check everything
node scripts/aidev.js approve release-staging <task>   # typed approval bound to the exact patch and staging tip
node scripts/aidev.js release staging <task>           # harness commit (first time only), feature commit, release.sh gate, guarded push
node scripts/aidev.js release-report <task> --wait 20  # CI, deploy job, staging tests, and the exact deployed commit
node scripts/aidev.js release staging <task> --recover # only after an interruption or failure
```
The existing `scripts/release.sh`, GitHub Actions pipeline (including self-hosted runner support) and your host's auto-deploy are used unchanged.
Actions and the host deploy independently, so a push is **not** a working deployment: the report is `SUCCESS` only when CI, the deploy job,
the staging tests **and** the deployed commit (from `/api/health` `commit`) all pass. A missing or different commit is reported as unverified or failed.
Production and rollback stay manual with `scripts/release.sh production` and `scripts/release.sh rollback ...` (preview first). See `START-HERE.md`.

## Layout
```
scripts/            aidev.js (CLI + gates), aidev-hook.js (enforcement), aidev-release.js, aidev-results.js, and the shell automation
plugin/aidev/       the Claude Code plugin: skills (onboard, develop, test, review, release) and agents
.claude/settings.json   project permissions + hooks (this is what enforces the roles)
templates/          test harness + GitHub pipeline seeded into every application
config/             project.env (manual overrides); generated.env and projects/ are runtime and git-ignored
workspace/code/     the loaded application (its own git repo, git-ignored)
.aidev/             tasks, approvals, evidence, hook logs (runtime, git-ignored)
examples/mern-todo  disposable demo application (needs a local mongod); scripts/aidev-demo-setup.sh builds a local git repo from it
test/               platform tests: node --test test/aidev.test.js test/aidev-negative.test.js test/aidev-stabilization.test.js test/aidev-release.test.js
docs/               HYBRID.md (architecture and enforcement matrix), DEPLOYMENT-PLAN.md, project-rules.md
```

## Where tests run
| Where | Which tests | How |
|---|---|---|
| Task worktree (this machine) | new tests, full regression, API + browser | `aidev verify` (uses `scripts/run-tests.sh`) |
| GitHub, clean machine | the same full suite | pipeline job `test`, on every push to the staging branch |
| Staging | full API + browser tests (disposable data) | pipeline job `deploy-staging` |
| Production | only read-only `@smoke` tests | pipeline job `deploy-live` (manual promotion) |

## Useful commands
| Command | Purpose |
|---|---|
| `scripts/doctor.sh` | health check of tools, versions, logins, plugin, hook, project, runner |
| `node scripts/aidev.js status` / `gate` / `resume` | where the task is, what blocks completion, continue after an interruption |
| `scripts/run-tests.sh [unit\|api\|e2e\|smoke\|all\|related] [--target dev\|staging\|live]` | run tests anywhere; `live` is smoke-only |
| `scripts/connect-hosting.sh --staging <url> [--staging-api <url>] ...` | tell the pipeline where staging and live are |
| `scripts/repair.sh`, `scripts/explore.sh` | explain a red GitHub run; explore a site in a real browser |
| `scripts/backup.sh`, `scripts/release.sh rollback ...`, `deploy/blue-green.sh` | existing backup, rollback and zero-downtime tools (human-run) |
| `node --test test/aidev.test.js test/aidev-negative.test.js test/aidev-stabilization.test.js test/aidev-release.test.js` | platform tests |

## Limits you should know
- Hooks and permission rules are best-effort for shell commands and the agents share your OS account. The gates (hashes, fingerprints, hook log) detect
  mistakes and shortcuts; nothing here is tamper-proof, and there is no OS sandbox.
- Approvals are bound to document hashes and typed in a terminal, but a person with the same account could edit state files.
- One application and one task at a time. Node-based applications were the validated stack.
- Never put secrets in files: they belong in `.env` and GitHub secrets. Agents cannot read `.env`.
- More detail: `docs/HYBRID.md`.

## Reliability layer (preflight, ports, security debt)
- Each task gets six distinct ports (frontend, backend, database for the task and for the baseline). START_CMD reads `PORT`, `AIDEV_FRONTEND_PORT`, `AIDEV_BACKEND_PORT`, `AIDEV_DB_PORT`, `AIDEV_DB_DIR`.
- Dependencies are installed automatically for every nested package (npm, yarn, pnpm or bun by lockfile). `INSTALL_MODE=command` keeps a custom `INSTALL_CMD`.
- PostgreSQL and MongoDB tools are found automatically and only appended to your PATH. Overrides: `AIDEV_PG_BIN`, `AIDEV_MONGO_BIN`, `EXTRA_PATH`.
- Failures are classified (infrastructure, application, test, security, unknown). The same infrastructure failure twice, or any other failure three times, stops the task; `node scripts/aidev.js unblock` needs a terminal. Tunables: `AIDEV_INFRA_SAME`, `AIDEV_SAME_FAILURE_MAX`, `AIDEV_INFRA_TOTAL`, `AIDEV_INFRA_RETRIES`, `AIDEV_READY_WAIT_S`, `AIDEV_STEP_TIMEOUT_S`, `API_HEALTH_PATH`.
- Existing dependency advisories are recorded as a baseline (`node scripts/aidev.js security-baseline`). A human can approve them as debt (`node scripts/aidev.js approve security-debt`, terminal only); such a task is never reported security-clean and `release-prep` refuses it. New high or critical advisories always block. Staging security checks are unchanged.

## Reliability layer (P1)
- Per-role agent time budgets **block** the task. Light mode: researcher/planner/reviewer 5 min, tester 10, developer 15; at most 3 agent starts per role and 6 test runs per stage. Full mode: 20/20/30, 45, 60 min; 6 starts, 30 test runs. Override with `AIDEV_LIGHT_AGENT_TIMEOUT_<ROLE>_S` / `AIDEV_FULL_AGENT_TIMEOUT_<ROLE>_S` (environment or the project's config). Warning at 80%; approval waits, pauses and blocked time are not counted; a long silent operation is. A human extends a budget with `node scripts/aidev.js extend ...` in a terminal. aidev blocks the task and refuses tool calls; it cannot kill a running agent. Also: `AIDEV_AGENT_RUNS_MAX`, `AIDEV_TEST_RUNS_MAX`, `AIDEV_SUBAGENT_LOOP_N`, optional `AIDEV_AGENT_TOKEN_LIMIT` (measured after an agent stops).
- Every block writes `evidence/blocker.md` (`node scripts/aidev.js blocker`). `node scripts/aidev.js usage` shows agent time, runs and tokens.
- `node scripts/aidev.js pause`, `resume`, `snapshot` and `recover <task> --into <dir> --recovery` keep and rebuild unfinished work. Nothing is discarded.
- `node scripts/aidev.js quick` runs only the frozen tests while developing; it is never verification. The baseline checkout and packages are reused only while provably identical (`AIDEV_BASELINE_REUSE=0` turns it off).

## Approvals and project test helpers (P2)
- `node scripts/aidev.js next` shows what is required now with the exact command; `node scripts/aidev.js approve` (no argument) presents the single pending approval and still needs the phrase typed in a terminal. VS Code tasks: `.vscode/tasks.json`.
- For PostgreSQL/MongoDB projects onboarding generates reviewed, validated, agent-protected helpers for login, authenticated API requests, synthetic users, seed and cleanup. See `docs/ONBOARDING.md`.
