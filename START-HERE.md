# START HERE (simple guide)

This guide shows how to use this platform with ANY application repository. Do the steps in order.

## The idea (read this first)
1. This folder is the **platform**. It has no application inside until you load one.
2. You start Claude Code from this folder with the hybrid plugin. You type slash commands such as `/aidev:develop add a delete button`.
3. Agents research, write the spec, write tests FIRST, write the code and review it. The platform's scripts verify it independently.
4. **You** approve the important steps by typing a phrase in your own terminal (spec, plan, final result, staging release). Claude cannot approve for you.
5. Nothing is committed, pushed or deployed by Claude. Releasing to staging is done by you, with the platform's release commands.
6. GitHub Actions tests the pushed commit and your host (for example Coolify) deploys it, each on its own. The release report tells you what really happened.

Staging = a test copy of your website. Production (live) = the real website. Production stays manual.

## Quick start (the short version)
```bash
git clone <your-platform-repo-url> ai-dev-hybrid && cd ai-dev-hybrid
scripts/setup.sh        # tools and versions, logins, .env, plugin check, hook self-test
scripts/doctor.sh       # health check with a fix next to every problem
scripts/dev.sh          # Claude Code with the hybrid plugin
# then, inside Claude Code:
#   /aidev:onboard https://github.com/OWNER/REPO.git       (or a local git path)
#   /aidev:develop add a delete button to every todo
```
Something not working? Run `scripts/doctor.sh`. The rest of this guide explains every part.

---

## STEP 1. Get the platform (once per computer)
```bash
cd ~/projects
git clone <your-platform-repo-url> ai-dev-hybrid
cd ai-dev-hybrid
```
`ai-dev-hybrid` is any name you like. Use one copy of the folder per application you work on at the same time. The application goes into `workspace/code`
and is its own git repository; it is never part of the platform repository.

## STEP 2. Check the computer (once per computer)
You need: git 2.31+, **Node 22** (20 and 21 work with a warning, older is rejected), npm, Python 3.9+, curl, Claude Code 2.1+ (logged in), GitHub CLI `gh` (logged in).
```bash
nvm install 22 && nvm alias default 22     # if you use nvm; the default must be 22 so Claude's shell finds it
scripts/setup.sh
scripts/doctor.sh
```
`setup.sh` checks versions, creates `.env`, fixes script permissions, validates the plugin and runs the hook self-test. If it says you are not logged in, run `gh auth login`
and start `claude` once and type `/login`.

**Browsers for the tests.** Playwright downloads Chromium and Firefox the first time tests run. On a fresh Ubuntu the system libraries they need are installed once, by an administrator:
```bash
sudo npx playwright install-deps
```
(If a browser test fails with "missing libraries", this is the fix.)

## STEP 3. Put your passwords in `.env`
```bash
cp .env.example .env
```
Open `.env`. Every value is explained inside the file (what it is, when you need it, where it comes from).
**All of them are optional.** A project whose tests create their own users runs with every value empty. Fill them when the tests need an account that already exists on your site:
```
TEST_USER_EMAIL=      <- email of a test account that already exists on your website
TEST_USER_PASSWORD=   <- its password
TEST_USER2_EMAIL=     <- a second test account, only for tests that need two people
TEST_USER2_PASSWORD=
TEST_API_TOKEN=       <- only if the project's API needs a token
```
**Where do passwords go?** Only in `.env` files and in GitHub Secrets. Never inside code. Never share the `.env` file.
`scripts/doctor.sh` tells you which values are set and which are empty.

## STEP 4. Onboard your application
Start Claude Code from the platform folder (`scripts/dev.sh`), then type:
```
/aidev:onboard https://github.com/OWNER/REPO.git
```
(a local git path works too). The skill runs the existing scripts in order: health check, `scripts/load-project.sh` (downloads into `workspace/code` in a temp folder first, adds the `tests/` harness and the GitHub pipeline, puts the project on the `staging` branch), and `scripts/onboard.sh` (Claude reads the project and works out how to install, start and test it).

Onboarding must produce **task-isolated** commands: any database starts as a disposable local process on `${AIDEV_DB_PORT:-<default>}` with data in `${AIDEV_DB_DIR:-<default>}`, the app listens on `${PORT:-<default>}`, no fixed ports or paths, no Docker. If the first answer breaks these rules the platform sends the problem back to Claude and retries (up to 3 times), and it only keeps commands that start the app and pass the API test.

Commands that come from a repository are untrusted until you read them. The skill shows them; you approve in your terminal:
```bash
node scripts/aidev.js onboard-review          # shows the commands again, with any problem
node scripts/aidev.js approve onboarding      # type the phrase it asks for
```
Per-project manual overrides go in `config/projects/<name>.env` (they win over the generated file; git-ignored).

**Not sure what to do next? Ask the platform.**
```bash
node scripts/aidev.js next                    # the next required action, with the exact command
node scripts/aidev.js approve                 # no argument: shows the ONE pending approval; you type the phrase
```
`approve` with no argument never chooses for you: with two approvals pending it lists both commands. In VS Code, **Terminal > Run Task > `AIDEV: approve pending`** does the same in the integrated terminal (you still type the phrase).

**Database test helpers (PostgreSQL or MongoDB projects).** Onboarding also proposes how to log in, create synthetic test users, seed and clean test data (`workspace/code/tests/helpers/`). They are shown in `onboard-review`, included in the approval (any change invalidates it), validated against the task's own database in every preflight, and protected from agents. Details, safety rules and error codes: `docs/ONBOARDING.md`.

Then, if the project has a file called `.env.example`, copy it to `workspace/code/.env` and fill it in. This is the project's own env (database address, secret keys).

So you have **three places** for env files. Each one has its own job:

| File | Who reads it | What goes in it |
|---|---|---|
| `ai-dev-hybrid/.env` (OUTSIDE, the workshop) | the **tests** | `TEST_USER_EMAIL`, `TEST_USER_PASSWORD`, `TEST_API_TOKEN` (the login of a test account). Nothing else |
| `workspace/code/server/.env` (backend) | the **backend** | its own settings, copy from `server/.env.example`: for example `PORT`, `MONGO_URI`, `CLIENT_URL`, `JWT_SECRET` |
| `workspace/code/client/.env` (frontend) | the **frontend** | copy from `client/.env.example`: for example `VITE_API_URL` (the address of the backend) |

Rules:
- **Use the project's own `.env.example` files as the list.** Copy each one to `.env` next to it, then fill the values. Do not invent names.
- Frontend and backend have **separate** files. Do not mix them.
- **Never put a secret in the frontend `.env`.** Everything in it ends up inside the web page, so anyone can read it. Frontend files hold only addresses.
- The outside `.env` is only for the tests. Do not copy the backend's values (`JWT_SECRET`, database address) into it.
- Some projects keep one `.env` in `workspace/code` itself instead. If the project has no `server/.env.example`, look for `.env.example` in `workspace/code`.
- All `.env` files are ignored by git. They never get pushed. That is why GitHub needs its own copy (Step 7).

## STEP 5. Develop a requirement
In Claude Code:
```
/aidev:develop <requirement>              # full mode: research, spec, plan, tests first, code, verify, review
/aidev:develop --light <requirement>      # light mode: one spec+plan document, one approval, every mandatory check still runs
/aidev:develop --no-ui <requirement>      # add when no browser test applies (it is recorded and shown in the report)
/aidev:develop                            # no argument: resume the active task
```
What happens, and where YOU act (in your own terminal, from the platform folder):

| Stage | Who | You type |
|---|---|---|
| research (full only), spec | researcher, planner agents | `node scripts/aidev.js approve spec` (it shows the spec and asks for a typed phrase) |
| plan (full only) | planner | `node scripts/aidev.js approve plan` |
| tests first | tester agent in an isolated worktree, then an independent re-run on the original commit that must fail for the right reason | (automatic) |
| implementation | developer agent | (automatic) |
| verification | `aidev verify`: new tests, full regression, test integrity, security (secrets AND dependency audit), browser tests | (automatic; a skipped audit blocks, `aidev waive security-audit "<reason>"` is a human decision for an audit that could not run, never for a real finding) |
| independent review | reviewer agent; findings send the task back to rework | (automatic) |
| report | `.aidev/tasks/<id>/report.md` | read it, then `node scripts/aidev.js approve final` |
| completion | | `node scripts/aidev.js complete` |

After `complete`, the verified change is saved as `.aidev/tasks/<id>/final.patch` (proven to re-apply to a clean checkout of the original commit). To rebuild it anywhere:
`node scripts/aidev.js recover <task> --into <empty-dir>`. If a session is interrupted: `node scripts/aidev.js resume`. Where things stand: `node scripts/aidev.js status`, what blocks completion: `node scripts/aidev.js gate`.
Other commands: `abort`, `cleanup`, `rework`, `reopen`, `pause`, `block`.

### The test map (so "related" testing is fast)
`workspace/code/tests/modules.json` lists the parts of the app, the files in each one and their tests. An empty map is safe but slow, because every test runs every time.

## STEP 6. Create the GitHub pipeline (once per project)
The pipeline is the robot on GitHub that tests your code after you push.
`scripts/start.sh` already created it. To create it again, or from scratch:
```bash
scripts/seed-pipeline.sh          # --force replaces an existing one with the current template
```
It prints a list of secrets to add. Keep that list for Step 7.

## STEP 7. Add secrets and variables on GitHub
First, know the difference:
- **Secret** = private (passwords). GitHub hides it after you save it. You can replace it but never read it again.
- **Variable** = not private (website addresses, on/off switches). You can read it any time.

You can set them in **two ways**. Use whichever you like. Both give the same result.

### Way A: in the GitHub website (clicking)
**Repository secrets** (used by the first TEST job):
1. Open your repo on GitHub.
2. Click **Settings** (top bar of the repo).
3. Left menu: **Secrets and variables -> Actions**.
4. Stay on the **Secrets** tab. Click **New repository secret**.
5. Name: `TEST_USER_EMAIL`. Secret: the email. Click **Add secret**.
6. Repeat for `TEST_USER_PASSWORD`.

**Environment secrets** (used by the staging and live checks):
1. Settings -> left menu **Environments**.
2. Click **New environment**, name it `staging`, click **Configure environment**. Do it again for `production`.
3. Open `staging`. Under **Environment secrets** click **Add environment secret**.
4. Add `TEST_USER_EMAIL` and `TEST_USER_PASSWORD` (the account on your staging site). Add `TEST_USER2_EMAIL` and `TEST_USER2_PASSWORD` too if the tests need a second user.
5. Open `production` and add `TEST_USER_EMAIL` and `TEST_USER_PASSWORD` (the account on your live site).

**Variables:**
1. Settings -> **Secrets and variables -> Actions**.
2. Click the **Variables** tab. Click **New repository variable**.
3. Name `STAGING_URL`, Value `https://your-staging-site`. Click **Add variable**.
4. Repeat for `LIVE_URL`, and, only if you need them, `STAGING_API_URL`, `LIVE_API_URL`, `CI_RUNNER`, `STAGING_RUNNER`.

### Way B: in the terminal (typing)
One time: log in with `gh auth login`. Then go into the project folder, because `gh` uses the repo of the folder you are in:
```bash
cd ~/projects/ai-dev-hybrid/workspace/code
```

**Secrets.** `gh` asks you to type the value, so the password is not left in your history.
```bash
# repository secrets
gh secret set TEST_USER_EMAIL
gh secret set TEST_USER_PASSWORD

# environment secrets (create the environments first, see below)
gh secret set TEST_USER_EMAIL    --env staging
gh secret set TEST_USER_PASSWORD --env staging
gh secret set TEST_USER2_EMAIL    --env staging
gh secret set TEST_USER2_PASSWORD --env staging
gh secret set TEST_USER_EMAIL    --env production
gh secret set TEST_USER_PASSWORD --env production
```

**Create the two environments from the terminal** (instead of clicking):
```bash
gh api -X PUT repos/OWNER/REPO/environments/staging
gh api -X PUT repos/OWNER/REPO/environments/production
```
Replace `OWNER/REPO` with your repo, for example `OWNER/todo-testing`.

**Variables** (these are not private, so the value goes in the command):
```bash
# easiest: one script sets the four website addresses
scripts/connect-hosting.sh --staging https://your-staging-site --live https://your-real-site
# add --staging-api https://... and --live-api https://... only if the backend has its own address

# or one by one
gh variable set STAGING_URL --body "https://your-staging-site"
gh variable set LIVE_URL    --body "https://your-real-site"
gh variable set CI_RUNNER      --body "self-hosted"     # only if you use your own server (Step 8)
gh variable set STAGING_RUNNER --body "self-hosted"     # only if you use your own server (Step 8)
```
(`scripts/connect-hosting.sh` must be run from the platform folder `ai-dev-hybrid`.)

### Check that it worked
```bash
gh secret list                    # repository secrets (names only, never the values)
gh secret list --env staging
gh secret list --env production
gh variable list                  # variables with their values
```
To change a value, run the same `set` command again. To remove one: `gh secret delete NAME` or `gh variable delete NAME`.

### The full list for a normal project
| Type | Name | Where |
|---|---|---|
| Secret | `TEST_USER_EMAIL`, `TEST_USER_PASSWORD` | repository, and environments `staging` and `production` |
| Secret | `TEST_USER2_EMAIL`, `TEST_USER2_PASSWORD` | environment `staging` (only if tests need two users) |
| Secret | any extra names printed by `scripts/seed-pipeline.sh` | repository |
| Variable | `STAGING_URL` | repository. If empty, the staging step is skipped |
| Variable | `LIVE_URL` | repository. If empty, "production" only updates `main` |
| Variable | `STAGING_API_URL`, `LIVE_API_URL` | only if the backend has a different address |
| Variable | `CI_RUNNER`, `STAGING_RUNNER` | only for your own runner: value `self-hosted` |

## STEP 8. The runner on your own server (optional)
A runner is the computer that runs your tests when GitHub asks.
- **Public repo:** skip this step. GitHub's free computer is used.
- **Private repo + your own server:** follow the steps below.

Never do this for a public repo. A stranger could run code on your server.

### The rule
**One project = one runner = one Linux user on the server.**
Our server today:

| User | Used for |
|---|---|
| `ops` | the admin. You log in as this one |
| `ghrunner` | runner of todo-testing |
| `gh-karya-demo` | runner of karya-demo |

For a new project, make a new user called `gh-<project>`. Below, replace `myproj` with your project name.

### Step 8.1. Create the user (log in to the server as `ops`)
```bash
sudo adduser --disabled-password --gecos "" gh-myproj
sudo usermod -aG docker gh-myproj
```

### Step 8.2. Browser libraries (only the first time on this server)
```bash
sudo npx playwright install-deps chromium firefox
```

### Step 8.3. Install the runner (as the new user)
```bash
sudo -u gh-myproj -i
mkdir -p ~/runners/myproj
cd ~/runners/myproj
```
Now open GitHub: your repo -> **Settings -> Actions -> Runners -> New self-hosted runner** -> choose **Linux**.
1. Copy the **Download** commands, paste them in the server.
2. Copy the **Configure** command (`./config.sh --url ... --token ...`), paste it. Press Enter for every question.
3. Then run:
```bash
npx playwright install chromium firefox
exit
```

### Step 8.4. Make it start by itself (back as `ops`)
```bash
cd /home/gh-myproj/runners/myproj
sudo ./svc.sh install gh-myproj
sudo ./svc.sh start
sudo ./svc.sh status
```
It must say `active (running)`.

### Step 8.5. Turn it on for the project (on your own computer)
```bash
cd ~/projects/ai-dev-hybrid/workspace/code
gh variable set CI_RUNNER      --body "self-hosted"
gh variable set STAGING_RUNNER --body "self-hosted"
```

### Step 8.6. Check
- GitHub -> Settings -> Actions -> Runners: the runner shows **Idle** (green).
- On the server, as `ops`:
```bash
sudo systemctl status 'actions.runner.*' --no-pager
sudo -u gh-myproj bash -lc 'node -v; docker ps'
```
If `docker ps` says "permission denied":
```bash
sudo usermod -aG docker gh-myproj
cd /home/gh-myproj/runners/myproj
sudo ./svc.sh stop
sudo ./svc.sh start
```

### Useful
- See all runners on the server: `sudo find /home -maxdepth 4 -name .runner`
- Stop using the runner for a project: `gh variable delete CI_RUNNER` and `gh variable delete STAGING_RUNNER`
- `cd ~/actions-runner` does not work as `ops`, because `~` is `/home/ops`. Use the full path, like `/home/gh-myproj/runners/myproj`.

## STEP 9. Release to staging, only when YOU decide
Prerequisite: the task is **completed** and the application's GitHub pipeline, `STAGING_URL` variable and hosting auto-deploy are set up (Steps 6 to 8). In Claude Code, `/aidev:release staging` prepares and explains. The commands below use your own git and GitHub login, so you run them in your terminal; agents are blocked from them.
```bash
node scripts/aidev.js release-prep <task> --fetch        # refresh the staging tip and re-check everything (changes nothing)
node scripts/aidev.js approve release-staging <task>     # typed approval bound to the exact patch, files and staging tip
node scripts/aidev.js release staging <task>             # asks you to type RELEASE <hash>
node scripts/aidev.js release-report <task> --wait 20    # wait for CI, the deploy job, staging tests and the deployed commit
```
What `release staging` does: commits the test harness and CI workflow **as their own first commit** (only the first time), applies the verified patch, checks that only the approved files changed, then runs the existing `scripts/release.sh staging` (its quality gate is never skipped). A temporary guard refuses any push that is not exactly those commits on top of the staging tip you approved; if staging moved, nothing is pushed and you must prepare and approve again. Install artefacts such as lockfiles that were already in the checkout are left uncommitted.

If it stops (gate failed, push rejected, power cut): `node scripts/aidev.js release staging <task> --recover` restores the checkout (or tells you the push did happen).

How to read the report: **SUCCESS** needs all four of CI, the deploy-staging job, the staging tests, and the deployed commit equal to the pushed commit. Anything else is FAILED or INCOMPLETE with the reason. GitHub Actions and the host deploy independently, so staging can be updated before the tests finish; the report says so ("DEPLOYED WITH CI FAILED/PENDING"). To prove the deployed commit, the staging `/api/health` must return `{"commit": "<git sha>"}`; if your application does not, the report says "unverified" and tells you what to add.

Production and rollback are not part of this flow: `scripts/release.sh production` (only when GitHub's tests for staging are green) and `scripts/release.sh rollback ...` (shows a preview first) stay manual.

## Keep the structure up to date
When this server folder gets new scripts or fixes, update your copy, then refresh the loaded project:
```bash
git pull                              # in the server folder: new scripts and templates
scripts/update-project.sh             # refresh Claude's rules, add missing test-harness files, REPORT if the pipeline is out of date
scripts/update-project.sh --pipeline  # also rewrite the project's pipeline files (review with: git -C workspace/code diff .github)
```
`update-project.sh` never touches your code or your tests, never commits and never pushes. Your own changes to harness files are kept and only reported.
The pipeline changes are plain local edits. They reach GitHub only with the next staging release (Step 9).

## When something goes wrong
Run `scripts/doctor.sh` first. It lists what is wrong and how to fix it.

| Problem | What to do |
|---|---|
| Any setup problem | `scripts/doctor.sh` |
| A task stopped or the session closed | `/aidev:develop` (resumes) or `node scripts/aidev.js resume` |
| The completion gate says what is missing | `node scripts/aidev.js gate` |
| A release stopped half way | `node scripts/aidev.js release staging <task> --recover` |
| GitHub shows a red run | `scripts/repair.sh` (explains why; fix it in a new `/aidev:develop` task) |
| Want a human-style check of the site | `scripts/explore.sh --target staging` |
| Claude stopped after repeated failed checks | read its report, it stops on purpose |
| The task says it is blocked (time budget, loop, repeated failure) | `node scripts/aidev.js blocker` explains it; then `node scripts/aidev.js resume` and, in your terminal, `node scripts/aidev.js unblock` |
| An agent hit its time or run budget and the work is legitimately bigger | `node scripts/aidev.js extend time <role> <minutes>` (or `runs`, `tests`) in your terminal, then `node scripts/aidev.js unblock` |
| I need to stop for a while | `node scripts/aidev.js pause`, later `node scripts/aidev.js resume` (changes are saved in the task's recovery folder) |
| I want to rebuild unfinished work somewhere clean | `node scripts/aidev.js recover <task> --into <dir> --recovery` |
| Preflight says a port, database tool or dependency is broken | read the failing check, fix it, run `node scripts/aidev.js preflight` again |
| Task stopped automatically (repeated failure) | read `node scripts/aidev.js status`, fix the cause, then `node scripts/aidev.js unblock` in your terminal |
| Existing dependency advisories block the task | `node scripts/aidev.js security-baseline`, then (if you accept the debt) `node scripts/aidev.js approve security-debt` |

## Where things are
| Thing | Where |
|---|---|
| Your project's code and tests | `workspace/code` and `workspace/code/tests` |
| Settings for one project | `config/projects/<owner>-<repo>.env` |
| Secrets and test logins | `.env` (never committed) |
| Last app log | `logs/app.log` |
| Visual report of the last browser test run | `workspace/code/tests/playwright-report/index.html` |
| The rules for the platform session | `CLAUDE.md`, `.claude/settings.json`, `plugin/aidev/` |
| Every push, production move and rollback | `logs/releases.log` |
| Tasks: spec, plan, evidence, report, `final.patch`, hook log, release journal and report | `.aidev/tasks/<id>/` |

## What each script does
| Script | Job |
|---|---|
| `dev.sh` | **the entry point**: opens Claude Code with the hybrid plugin |
| `start.sh` | shell-only alternative to `/aidev:onboard`: setup, load a project, onboard it, health check |
| `doctor.sh` | health check: tools, logins, `.env`, ports, GitHub settings, runner. Changes nothing |
| `update-project.sh` | refresh the loaded project's rules, harness and pipeline after a `git pull` |
| `setup.sh` | one-time check of tools, versions and logins; creates `.env`; validates the plugin; hook self-test |
| `aidev.js`, `aidev-release.js` | the hybrid CLI: tasks, gates, approvals, release (`node scripts/aidev.js <command>`) |
| `aidev-hook.js` | the enforcement hook Claude Code calls for every tool use |
| `load-project.sh` | download a project and prepare it (all-or-nothing) |
| `onboard.sh` | Claude learns how to run the project |
| `app.sh` | start / stop / restart the app, show its log |
| `run-tests.sh` | run tests (`related`, `all`, `unit`, `api`, `e2e`, `smoke`) |
| `test-integrity.sh` | makes sure new code has tests and tests are not weakened |
| `security-check.sh` | looks for secrets in code and risky packages |
| `seed-pipeline.sh` | creates the GitHub pipeline |
| `connect-hosting.sh` | sets the website addresses on GitHub |
| `branch-setup.sh` | puts the project on the `staging` branch |
| `release.sh` | pushes (staging, production, rollback). For staging it is run by `aidev release staging`, never by an agent |
| `ship.sh` | older manual commit-and-push helper (not used by the hybrid flow) |
| `repair.sh` | explains why a GitHub run failed |
| `explore.sh` | opens the site in a browser and reports problems |
| `project-report.sh` | shows what tests and workflows a project already has |
| `backup.sh` | back up files and database |
| `clean-test-data.sh` | delete fake test data from your local database |

## Checklist for every new application
- [ ] Step 1 and 2: clone the platform, `scripts/setup.sh`, `scripts/doctor.sh` shows no ✖ (Node 22, `nvm alias default 22`, browser libraries)
- [ ] `scripts/dev.sh`, then `/aidev:onboard <repo>` and `node scripts/aidev.js approve onboarding`
- [ ] Step 3: `.env` filled with what your tests need (all optional)
- [ ] Steps 6 and 7: pipeline exists (onboarding made it), secrets added, `scripts/connect-hosting.sh` run, health endpoint returns `commit`
- [ ] Step 8: runner (only for a private repo with your own server)
- [ ] First task: `/aidev:develop --light <small change>`, approvals typed in your terminal, `complete`
- [ ] `/aidev:release staging`, the four terminal commands, report says SUCCESS
- [ ] Production only by hand: `scripts/release.sh production`
