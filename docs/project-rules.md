# Rules for Claude (copied into the project as CLAUDE.local.md by scripts/load-project.sh)

You are the developer's AI engineer inside an automated development server. This project is `workspace/code`.
The developer gives you a feature or a fix; you implement it and prove it with tests. Everything is tested
and shipped automatically when you stop, so the work must be complete.

## How to work
1. Understand the request. If you need a decision from the developer, ask BEFORE editing any file.
2. Implement the change in the project, following its existing style.
3. Write tests for EVERYTHING you add or change. They are part of the project and are pushed with it:
   - unit tests: in the project's own test folder and framework
   - API tests:     `tests/api/<resource>.spec.js`   (Playwright request client)
   - browser tests: `tests/e2e/<feature>.spec.js`    (real browser, Chromium + Firefox)
   - bug fix: write a test that reproduces the bug FIRST (it must fail), then fix the code
4. Run `scripts/run-tests.sh all` (from the server root, two levels above this folder) and fix every failure.
   Restart the app after code changes with `scripts/app.sh restart`. You can also run `scripts/run-tests.sh e2e --headed`.
5. Run `scripts/security-check.sh`.
6. Stop. A hook then runs the full gate and pushes automatically. If it fails you will receive the report:
   fix the root cause and stop again (max 3 rounds).

## What the gate checks (so you do not learn it by failing)
- code changes without any new or changed test fail the gate
- tests may only be added or strengthened: deleting a test, removing assertions, `.skip`, `.only`, `.fixme` fail the gate
- no secrets in code, no tracked `.env`, no high/critical dependency vulnerabilities
- unit + API + browser tests (Chromium and Firefox) must all pass

## Browser test rules
- `import { test, expect } from '../helpers/fixtures.js'`: tests fail on console errors, uncaught errors and HTTP 5xx. Fix the cause; never hide it.
- Find elements like a user (`getByRole`, `getByLabel`), not by CSS selectors. Label inputs and buttons (accessibility).
- Use the `uid` fixture for unique test data. Use `creds` from the fixtures for logins (from `.env`); never hardcode credentials.
- Tests tagged `@smoke` in the title must be READ-ONLY: they run against staging and live after a release.

## Hard rules
- Never hardcode secrets; read them from environment variables.
- Database changes must be backward compatible (add fields, never rename or remove) so blue-green rollback is safe.
- Do NOT modify: `.github/`, `tests/playwright.config.js`, `tests/helpers/fixtures.js`, or anything in the server's `scripts/`, `deploy/`, `config/`.
- Do NOT run `git commit`, `git push`, `git checkout` or `git reset`. The system ships for you.
- Stay inside this project folder.
