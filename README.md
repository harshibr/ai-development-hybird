# AI Development System

A reusable development server for any project. The developer tells Claude (in the terminal) what to build or fix;
Claude codes it and writes the tests; the system runs unit, API and browser tests automatically, pushes to GitHub,
and CI/CD tests again, deploys to staging, then live.

```
              Staging server        Live server
                    ▲                    ▲
                    └──── CI/CD ─────────┘      (project's .github/workflows/pipeline.yml, blue-green)
                            │
                         GitHub
                            │
 Browser testing ──►  Development server  ◄── Developer
 API testing     ──►  (this folder)       ◄── Claude
                            │
                    Testing environment = tests/ inside the project
```

## Layout
```
ai-development-system/
├── workspace/
│   └── code/              <- the project (git clone). Everything pushed to GitHub comes from here
│       ├── <project source>
│       └── tests/         <- test cases, separate from source, committed WITH the project
│           ├── e2e/       browser tests (Chromium + Firefox)
│           ├── api/       API tests
│           └── helpers/   fixtures (fail on console errors / 5xx), credentials from .env
├── scripts/               setup, load-project, dev, app, run-tests, test-integrity, security-check, release, ship, backup
├── deploy/blue-green.sh   zero-downtime release + rollback
├── templates/             test harness + GitHub pipeline seeded into every project
├── config/project.env     per-project commands/URLs (auto-detected if empty)
├── .claude/settings.json  permissions: protection of the tooling (no automatic push)
├── backups/  logs/  docs/
└── .env.example           test credentials / secrets template
```

## Use it
```bash
scripts/setup.sh                       # once: check tools, Claude + GitHub login, create .env
scripts/load-project.sh <repo-url>     # clone into workspace/code, seed tests/ + pipeline, Claude reads the README/code and
                                       # works out how to run it (writes config/generated.env, then proves it by starting the app)
scripts/dev.sh                         # start the app (http://127.0.0.1:3000) and open Claude (nothing is pushed until you say so)
```
Then just type the task to Claude ("add a search box", "fix the login bug"). Claude codes it, writes tests, runs
`scripts/run-tests.sh all` and `scripts/security-check.sh`, then **stops and reports. Nothing is pushed automatically.**
When you are happy, tell Claude:

- "push to staging" -> `scripts/release.sh staging`: integrity + security + all tests, then commit and push
- "move to production" -> `scripts/release.sh production`: only if GitHub's tests for staging are green
- "push to both" -> staging, wait for green, then production

**GitHub CI/CD** then runs: test -> deploy staging -> full tests on staging; on `main`: deploy live -> read-only smoke tests.

Switch project: `scripts/load-project.sh <other-repo-url>` (old clone is moved into `backups/`, never deleted).
Prefer pull requests over direct staging pushes? Set `SHIP_TARGET=branch` in `config/project.env`.

## Commands
| Command | Purpose |
|---|---|
| `scripts/load-project.sh <url> [--branch b] [--force] [--no-onboard]` | clone project (default branch), seed tests + pipeline, onboard |
| `scripts/onboard.sh [--force]` | Claude reads the project and writes + verifies its run settings |
| `scripts/dev.sh` | app + Claude (pushes only on your instruction) |
| `scripts/app.sh start\|stop\|restart\|status\|logs` | run the dev app for browser access |
| `scripts/run-tests.sh [unit\|api\|e2e\|smoke\|all] [--target dev\|staging\|live] [--headed]` | run tests anywhere; `live` is smoke-only |
| `scripts/test-integrity.sh` / `scripts/security-check.sh` | the two gate checks |
| `scripts/ship.sh -m "msg" [--to staging\|branch]` | manual gate + commit + push |
| `scripts/backup.sh [list\|restore <ts>]` | back up uploaded files and database |
| `deploy/blue-green.sh deploy [ref]\|rollback\|status` | zero-downtime release on a server |

## Configure per project
You do not have to. `load-project.sh` runs `scripts/onboard.sh`: Claude (read-only) reads the README, package files and code,
writes install / start / port / health-check / test settings to `config/generated.env`, and the server verifies them by
starting the app and running the API test (Claude gets the error and retries, up to 3 times). If Claude needs something
only you know (a secret, a choice) it asks you. Redo it any time with `scripts/onboard.sh --force`.
`config/project.env` is only for manual overrides (e.g. `SHIP_TARGET`, `STAGING_URL`, `LIVE_URL`); it wins over the generated
file. Files in `config/` are read as plain `KEY=VALUE` text and never executed; wrap values containing spaces in single quotes.
Secrets and test logins go in `.env` (never committed) and GitHub Secrets.

## Where tests run (dev, staging, production)
| Where | Which tests | How |
|---|---|---|
| Dev (this server) | unit + API + browser (Chromium, Firefox) | `scripts/run-tests.sh all`, and automatically when Claude stops |
| GitHub, on a clean machine | the same full suite | pipeline job `test`, on every push to the staging branch and on pull requests |
| Staging server | FULL API + browser tests (staging data is disposable) | pipeline job `deploy-staging`, or `scripts/run-tests.sh all --target staging --url https://staging...` |
| Production | ONLY read-only tests tagged `@smoke` (they never change data) | pipeline job `deploy-live`, or `scripts/run-tests.sh smoke --target live --url https://...` |

Staging/live stages of the pipeline switch on when the GitHub repository variables `STAGING_URL` / `LIVE_URL` exist. **No-servers mode:**
without `STAGING_URL`, the staging stage is skipped and the tested commit is merged into the release branch (`master`/`main`) right after the
`test` job passes. The promote step MERGES (it does not require a straight fast-forward), and `scripts/branch-setup.sh` brings the release
branch into `staging` at the start of every session so the two never drift apart. `scripts/project-report.sh` lists the tests and workflows a project already has and how they run.
Shipping goes to the `staging` branch by default and creates it if missing (`scripts/branch-setup.sh`).

## Real sites, exploring, repairing
- `scripts/connect-hosting.sh --staging <url> [--staging-api <url>] --live <url> [--live-api <url>]` tells the pipeline where your real staging/live are
  (Vercel, Render, Netlify, your own servers). After each push the pipeline WAITS until the host runs that commit (`.github/ci/wait-deploy.sh`), runs the
  tests against the real site, and writes a proof table on the run page (`.github/ci/summary.sh`). Both are copied into every new project by `seed-pipeline.sh`.
- `scripts/explore.sh --target dev|staging|live`: a real browser at phone/tablet/desktop size, awkward input, and Claude looking at the screenshots; writes `logs/explore-*/report.md`. Live is look-only.
- `scripts/repair.sh [--watch] [--rerun]`: when GitHub is red, saves the failing log and says why in plain words (hosting hiccup vs code/test problem). Claude then fixes code problems locally; you push.
- `scripts/release.sh rollback local|staging|production|both [--to ref | --back N] [--yes]`: undo with new commits, preview first.

## One-time GitHub setup (per project)
Create `staging` and `main` branches; Actions workflow permissions = read and write; add variables `STAGING_URL`,
`LIVE_URL` and secrets (`TEST_USER_EMAIL`, `TEST_USER_PASSWORD`, deploy keys). Fill in the `ADAPT` lines of the
seeded pipeline with your real deploy commands (it can call `deploy/blue-green.sh` on the servers).

## Safety
Claude cannot edit the tooling, CI files or test harness, and cannot commit/push itself. Live testing is read-only.
Pushes never touch `main` directly: only CI promotes a commit after staging passes. Secrets stay in `.env`/GitHub Secrets.
Database changes must be backward compatible so blue-green rollback is safe.
