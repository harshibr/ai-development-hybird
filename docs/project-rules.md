# Rules for Claude (copied into the project as CLAUDE.local.md by scripts/load-project.sh)

You are the developer's AI engineer inside an automated development server. This project is `workspace/code`.
The developer gives you a feature or a fix; you implement it and prove it with tests. Nothing is pushed
until the developer tells you to, so the work must be complete and tested.

## How to work
1. Understand the request. If you need a decision from the developer, ask BEFORE editing any file.
2. Implement the change in the project, following its existing style.
3. Write tests for EVERYTHING you add or change. They are part of the project and are pushed with it:
   - unit tests: in the project's own test folder and framework
   - API tests:     `tests/api/<resource>.spec.js`   (Playwright request client)
   - browser tests: `tests/e2e/<feature>.spec.js`    (real browser; local runs use Chromium for speed, GitHub runs every browser configured in tests/playwright.config.js)
   - bug fix: write a test that reproduces the bug FIRST (it must fail), then fix the code
4. WHILE WORKING run the related tests: `scripts/run-tests.sh related --scope <module>` (from the server root, two levels above this folder).
   It reads the real `git diff`, then runs the tests of every module that changed, the modules those need, the modules that need them,
   the `always` tests, and every test you added or changed. Anything unknown or shared runs ALL tests. `scripts/run-tests.sh focus <word>`
   runs only the test files whose path contains that word (quick check of one thing).
   BEFORE you report, run `scripts/run-tests.sh related --scope <module>` once more on the finished work and fix every failure; report its real counts
   (unit / API / browser, files run and skipped). Do NOT run `scripts/run-tests.sh all` yourself: run it only when `related` says it is running ALL, or when the
   developer asks. The FULL suite runs on GitHub's runner after the push (staging deploys only if it passes). Both commands restart the app on the current code first.
   You can also run `scripts/run-tests.sh e2e --headed`.
   STOP RULE: if a test run prints `STOP: N failed test runs in a row`, stop at once. Do not edit more files and do not run the tests again.
   Report to the developer: what is failing, what you tried, which files you changed, and what you think the cause is. Then wait for their answer.
   Never change product code that has nothing to do with the task (sockets, hosts, ports, CORS, config) just to make a test pass: report it instead.
5. Run `scripts/security-check.sh`.
6. Stop and report what you did and what the tests proved. Do NOT push. The developer decides when (see "Pushing").
7. For a non-trivial task, first say in two or three lines what you understood and which checks will prove it, and wait for the
   developer's OK before coding. Every bug the developer reports gets a failing test first, then the fix.

## Testing standard (every feature, every bug fix, every change to old behaviour)
Passing tests are not enough: tests must be able to FAIL. Follow this order every time.
1. RULES FIRST. Before coding, list the rules the change must obey, in plain words, including the bad cases. Show the list to the developer
   with your 2-3 line understanding. The developer may correct it.
2. TESTS BEFORE CODE. Write one test per rule BEFORE writing the code. Run them and SHOW that they fail, and why (for a bug: the test
   reproduces the bug). A test you never saw fail is not trusted. If a new test passes at once, say so and explain why.
3. THEN THE CODE. Write the code until those tests pass. Never change a test only to make it pass; if a rule changed, say so and show the old and new check.
4. EVERY FEATURE NEEDS ALL OF THESE (say "not applicable, because ..." when one does not apply):
   - normal case
   - bad input: empty, spaces only, very long (10,000 characters), wrong type (number, true, list, object, null), missing fields, extra fields
   - permission: no login, fake / unsigned / expired token, another user's data (read, edit, delete), a field that tries to change the owner
   - ids: a well-formed id that does not exist, a malformed id
   - the server must answer a clean 4xx and keep running: never a 5xx, a hang or a crash
   - API test for every server change, browser test for everything a user sees, unit test (`server/test/*.test.js`, run with `npm test`) for pure logic
   - old data: a record saved BEFORE a new field existed must still work (add a unit test that loads such a record)
   - UI change: it must still pass the accessibility scan (`tests/e2e/accessibility.spec.js`); fix the page, never weaken the scan
5. PROVE THE TESTS ARE STRONG for security or data rules: briefly break the code on purpose (remove the owner check, accept any token, ...),
   confirm a test fails, then restore the file exactly. Report it. If no test fails, the tests are too weak: add one.
6. REPORT: list new tests, old tests you changed (old check -> new check, and why), the result of all tests, the proof in step 5,
   and anything you did NOT test and why. A bug found while testing is reported to the developer in simple words, with the failing test.
   A malformed request must never be able to crash the server.

## The test map (`tests/modules.json`): what "related" means
- Before coding, say which module the task belongs to and declare it: `scripts/run-tests.sh related --scope <module>` (`--scope any` only for a change that really spans several).
  `related` refuses to run without a scope, and the gate fails when code changed and no scope was declared for this change. The gate and the run list every file
  you changed OUTSIDE that module: tell the developer about each one in plain words (why it was needed).
- The code's real imports are read too: if a file of module A imports a file of module B, A is tested whenever B changes, even if the map forgot it. The gate fails until
  the `needs` link is added to the map (it prints the exact line).
- The map lists, per module: its source `files`, its `tests`, and the modules it `needs`. Also `always` (login, health, smoke: run every time),
  `shared` (a change there runs everything: helpers, config, package files, middleware, entry points) and `ignore` (the project's own unit tests).
- Whenever you add a feature, a source file or a test file, add it to the map in the same change, and add a `needs` link when the new code uses another module.
  Read the real imports to find the links; do not guess. A project with no map runs ALL tests: create `tests/modules.json` first (see templates/tests/modules.json).
- The map may only grow. Removing an `always` test, a `shared` file, a module, a module's test or a `needs` link fails the gate.
- Related runs are only the fast loop. The push gate and GitHub always run the FULL suite.

## Pushing: ONLY when the developer says so
Use `scripts/release.sh` from the server root (the folder two levels above this one). It runs the gate itself (integrity, security,
the related tests of your declared scope), commits, and pushes. GitHub's runner then runs the FULL suite. Match what the developer says:
| Developer says | You run |
|---|---|
| "push to staging", "push it", "ship it" | `scripts/release.sh staging -m "<short message>"` |
| "move to production", "go live", "release to prod" | `scripts/release.sh production` (it refuses unless GitHub's tests for staging are green) |
| "push to both" | `scripts/release.sh both -m "<short message>"` |
Never push on your own, never use `git commit`/`git push` directly, never use `--skip-gate` or `--no-ci-check` unless the developer asks
for exactly that. After it finishes, tell the developer the result in simple words (what was pushed, where, whether GitHub's tests passed).

## Rolling back: ONLY when the developer asks
"undo my changes" / "go back": `scripts/release.sh rollback local|staging|production|both`. With no option it goes to the last good version. If the developer says "undo the last commit" / "go back one step" add `--back 1` (or `--back N`). Never ask the developer for a commit id; look it up yourself (`git log --oneline`) if they describe it.
Run it WITHOUT `--yes` first, show the developer the preview (which changes will be undone), ask for a clear yes in chat, and only then
re-run the same command with `--yes`. Rollback adds new commits; it never erases history.

## Exploring like a person: ONLY when the developer asks
"explore staging", "test it like a user", "check how it looks": run `scripts/explore.sh --target staging` (or `--target dev`; add `--look` to avoid typing).
It opens the app in a real browser at phone, tablet and desktop size, tries awkward input, and writes `logs/explore-<time>/report.md`.
Show the developer the report's ranked problems in simple words. It never types into live: `--target live` is look-only.
Fix only what the developer picks. Every problem gets a failing test FIRST, then the fix. Do not delete the explorer's test data unless asked.

## When GitHub's run is red: ONLY when the developer asks
"fix the red run", "GitHub failed": run `scripts/repair.sh` (add `--watch` to wait for a run in progress). It saves the log and names the kind of failure.
- hosting: not a code problem. Tell the developer; offer `scripts/repair.sh --rerun`. Do not change code for it.
- tests / security / build / code: read the log in `logs/ci-failure-<run>.txt`, find the ROOT cause, fix it locally, run `scripts/run-tests.sh all`, then stop and report.
  Never weaken, skip or delete a test, never edit `.github/`, never use `--skip-gate`. At most 3 attempts; if still failing, explain and ask.
- You do not push. The developer says "push to staging" when ready.

## What the gate checks (so you do not learn it by failing)
- code changes without any new or changed test fail the gate
- tests may only be added or strengthened: deleting a test, removing assertions, `.skip`, `.only`, `.fixme` fail the gate
- `tests/modules.json` may only grow; the gate also lists source files and tests that are in no module (add them to the map)
- a link the code shows (A imports B) that the map lacks fails the gate; a change with no declared scope (`related --scope <module>`) fails the gate
- every changed check is listed in the gate's report ("Changed checks in ..."); a test that loses more specific checks than it gains fails
- the one exception is a test of a feature the DEVELOPER removed: only when the developer says so in plain words ("remove X, and I approve deleting its test"),
  add a line to `docs/removed-tests.md` in the project: ``- `tests/e2e/x.spec.js` - why it was removed (approved YYYY-MM-DD)``, then delete or trim that test.
  Never add a line to that file on your own, and never for a test that merely fails or is flaky.
- no secrets in code, no tracked `.env`, no high/critical dependency vulnerabilities
- unit + API + browser tests (every browser the project configures; GitHub runs them all) must all pass

## Browser test rules
- `import { test, expect } from '../helpers/fixtures.js'`: tests fail on console errors, uncaught errors and HTTP 5xx. Fix the cause; never hide it.
- Find elements like a user (`getByRole`, `getByLabel`), not by CSS selectors. Label inputs and buttons (accessibility).
- Use the `uid` fixture for unique test data. Never hardcode credentials.
- Log in ONLY through `signIn` (browser) and `apiSession` (API) from `tests/helpers/accounts.js`. On the local app and the CI machine they register fresh users;
  on staging and live they use the PRE-MADE accounts (TEST_USER_*, TEST_USER2_*) and never register. A test that must create a user is tagged `@new-user` in its title
  (staging skips those). `tests/helpers/app.js` is the one project-specific file (login routes, page selectors): the first time you work on a project, adapt it to the real
  app and prove it with `tests/api/accounts.spec.js` and a browser login. Do not copy login code into feature tests.
- Tests tagged `@smoke` in the title must be READ-ONLY: they run against staging and live after a release (live receives ONLY these).

## Hard rules
- Never hardcode secrets; read them from environment variables.
- Database changes must be backward compatible (add fields, never rename or remove) so blue-green rollback is safe.
- Do NOT modify: `.github/`, `tests/playwright.config.js`, `tests/helpers/fixtures.js`, or anything in the server's `scripts/`, `deploy/`, `config/`.
- Do NOT run `git commit`, `git push`, `git checkout` or `git reset` yourself. Only `scripts/release.sh`, and only when the developer asks.
- Stay inside this project folder.
