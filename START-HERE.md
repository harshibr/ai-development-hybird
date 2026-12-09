# START HERE (simple guide)

This guide shows how to use this folder with ANY project. No experience needed. Do the steps in order.

## The idea (read this first)
1. This folder is your **workshop**. It has no project inside until you load one.
2. You load a project from GitHub. It goes into `workspace/code`.
3. You tell Claude what you want, in normal words ("add a delete button").
4. Claude writes the code and the tests, and runs them. Then it stops. **It never pushes by itself.**
5. When YOU say "push to staging", GitHub tests everything again and puts it on your test website.
6. When YOU say "move to production", it goes to your real website.

Staging = a test copy of your website. Production (live) = the real website.

## Quick start (the short version)
```bash
git clone https://github.com/harshibr/ai-development-system.git my-project-dev && cd my-project-dev
scripts/start.sh https://github.com/OWNER/REPO.git     # checks the computer, loads the project, onboards it, creates the pipeline, runs the health check
scripts/dev.sh                                          # start the app and Claude
```
Something not working? Run `scripts/doctor.sh`. It checks tools, logins, `.env`, ports, GitHub settings and the runner, and prints the fix next to each problem.
The rest of this guide explains every part.

---

## STEP 1. Get this workshop (once per project)
```bash
cd ~/projects
git clone https://github.com/harshibr/ai-development-system.git my-project-dev
cd my-project-dev
```
`my-project-dev` is any name you like. Use one copy of the folder for each project you work on at the same time.

## STEP 2. Check the computer (once per computer)
```bash
scripts/setup.sh
```
It checks that your tools work and that you are logged in to Claude and GitHub, and creates `.env` if it is missing.
If it says you are not logged in to GitHub, run `gh auth login`.
(You can skip this step: `scripts/start.sh` in Step 4 runs it for you.)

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

## STEP 4. Load your project
```bash
scripts/start.sh https://github.com/OWNER/REPO.git
```
Replace OWNER/REPO with your project. `start.sh` is the one command that does everything in order: Step 2's check, then the load, then onboarding, the pipeline, and a final health check. The load part:
- downloads the project into `workspace/code` (in a temp folder first: if anything fails, the project that was loaded before stays untouched)
- gives Claude its rules
- adds the test folder `tests/`
- lets Claude read the project and learn how to start it (onboarding)
- creates the GitHub pipeline files (Step 6) and puts the project on the `staging` branch

Options: `--branch <name>` to use another branch, `--no-onboard` to skip the Claude reading and set things by hand in `config/projects/<owner>-<repo>.env`, `--force` to replace a project that has unsaved changes (the old one is moved to `backups/`, not deleted).
(The older command `scripts/load-project.sh <repo>` still works; `start.sh` just adds the checks around it.)

Then, if the project has a file called `.env.example`, copy it to `workspace/code/.env` and fill it in. This is the project's own env (database address, secret keys).

So you have **three places** for env files. Each one has its own job:

| File | Who reads it | What goes in it |
|---|---|---|
| `my-project-dev/.env` (OUTSIDE, the workshop) | the **tests** | `TEST_USER_EMAIL`, `TEST_USER_PASSWORD`, `TEST_API_TOKEN` (the login of a test account). Nothing else |
| `workspace/code/server/.env` (backend) | the **backend** | its own settings, copy from `server/.env.example`: for example `PORT`, `MONGO_URI`, `CLIENT_URL`, `JWT_SECRET` |
| `workspace/code/client/.env` (frontend) | the **frontend** | copy from `client/.env.example`: for example `VITE_API_URL` (the address of the backend) |

Rules:
- **Use the project's own `.env.example` files as the list.** Copy each one to `.env` next to it, then fill the values. Do not invent names.
- Frontend and backend have **separate** files. Do not mix them.
- **Never put a secret in the frontend `.env`.** Everything in it ends up inside the web page, so anyone can read it. Frontend files hold only addresses.
- The outside `.env` is only for the tests. Do not copy the backend's values (`JWT_SECRET`, database address) into it.
- Some projects keep one `.env` in `workspace/code` itself instead. If the project has no `server/.env.example`, look for `.env.example` in `workspace/code`.
- All `.env` files are ignored by git. They never get pushed. That is why GitHub needs its own copy (Step 7).

## STEP 5. Start working
```bash
scripts/dev.sh
```
It starts the app (open the address it shows) and Claude. Type what you want, for example:
"Add a button to delete a todo."

Claude then:
1. tells you what it understood and waits for your OK
2. writes tests first
3. writes the code
4. runs the related tests and a security check
5. stops and tells you the result

### The test map (so "related" testing is fast)
`workspace/code/tests/modules.json` lists the parts of the app, the files in each one and their tests.
Claude grows it as it adds features. An empty map is safe but slow, because every test runs every time.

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
cd ~/projects/my-project-dev/workspace/code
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
Replace `OWNER/REPO` with your repo, for example `harshibr/todo-testing`.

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
(`scripts/connect-hosting.sh` must be run from the workshop folder `my-project-dev`.)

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
cd ~/projects/my-project-dev/workspace/code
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

## STEP 9. Push, only when YOU decide
Tell Claude these words:
| You say | What happens |
|---|---|
| `push to staging` | checks run, code goes to the `staging` branch, GitHub tests it, your test website is updated and tested |
| `move to production` | checks that staging is green, updates `main`, your real website is updated and checked. It goes back by itself if the check fails |
| `push to both` | both of the above |
| `rollback` | shows a preview first. It really runs only after you agree |

## Keep the structure up to date
When this server folder gets new scripts or fixes, update your copy, then refresh the loaded project:
```bash
git pull                              # in the server folder: new scripts and templates
scripts/update-project.sh             # refresh Claude's rules, add missing test-harness files, REPORT if the pipeline is out of date
scripts/update-project.sh --pipeline  # also rewrite the project's pipeline files (review with: git -C workspace/code diff .github)
```
`update-project.sh` never touches your code or your tests, never commits and never pushes. Your own changes to harness files are kept and only reported.
The pipeline changes are plain local edits. They reach GitHub only when you say `push to staging`.

## When something goes wrong
Run `scripts/doctor.sh` first. It lists what is wrong and how to fix it.

| Problem | What to say |
|---|---|
| GitHub shows a red run | "fix the red run" (Claude explains why and fixes it on your computer, it does not push) |
| Want a human-style check of the site | "explore staging" |
| Claude stopped after repeated failed tests | read its report, it stops on purpose |

## Where things are
| Thing | Where |
|---|---|
| Your project's code and tests | `workspace/code` and `workspace/code/tests` |
| Settings for one project | `config/projects/<owner>-<repo>.env` |
| Secrets and test logins | `.env` (never committed) |
| Last app log | `logs/app.log` |
| Visual report of the last browser test run | `workspace/code/tests/playwright-report/index.html` |
| The rules Claude follows | `docs/project-rules.md` (copied to `workspace/code/CLAUDE.local.md`) |
| Every push, production move and rollback | `logs/releases.log` |

## What each script does
| Script | Job |
|---|---|
| `start.sh` | **the entry point**: setup, load a project, onboard it, health check |
| `doctor.sh` | health check: tools, logins, `.env`, ports, GitHub settings, runner. Changes nothing |
| `update-project.sh` | refresh the loaded project's rules, harness and pipeline after a `git pull` |
| `setup.sh` | one-time check of tools and logins |
| `load-project.sh` | download a project and prepare it (all-or-nothing) |
| `onboard.sh` | Claude learns how to run the project |
| `dev.sh` | start the app and Claude |
| `app.sh` | start / stop / restart the app, show its log |
| `run-tests.sh` | run tests (`related`, `all`, `unit`, `api`, `e2e`, `smoke`) |
| `test-integrity.sh` | makes sure new code has tests and tests are not weakened |
| `security-check.sh` | looks for secrets in code and risky packages |
| `seed-pipeline.sh` | creates the GitHub pipeline |
| `connect-hosting.sh` | sets the website addresses on GitHub |
| `branch-setup.sh` | puts the project on the `staging` branch |
| `release.sh` | the only script that pushes (staging, production, both, rollback) |
| `ship.sh` | commit and push (used by release.sh) |
| `repair.sh` | explains why a GitHub run failed |
| `explore.sh` | opens the site in a browser and reports problems |
| `project-report.sh` | shows what tests and workflows a project already has |
| `backup.sh` | back up files and database |
| `clean-test-data.sh` | delete fake test data from your local database |

## Checklist for every new project
- [ ] Step 1: clone the workshop
- [ ] Step 2 and 4: `scripts/start.sh <repo>` (runs the setup check, loads the project, creates the pipeline)
- [ ] `scripts/doctor.sh` shows no ✖
- [ ] Step 3: `.env` filled with what your tests need (all optional)
- [ ] Step 5: `scripts/dev.sh` works
- [ ] Step 6: pipeline exists (start.sh made it)
- [ ] Step 7: secrets added, `scripts/connect-hosting.sh` run
- [ ] Step 8: runner (only for a private repo with your own server)
- [ ] First task finished, say `push to staging`, wait for green
- [ ] Say `move to production`
