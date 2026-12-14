# Onboarding a project, and its test helpers (PostgreSQL / MongoDB)

This page is the detail behind STEP 4 of `START-HERE.md`. Everything here is one terminal command; the approval is always typed by you.

## 1. The short path

```bash
scripts/dev.sh                                   # Claude Code in the platform folder
/aidev:onboard https://github.com/OWNER/REPO.git # inside Claude Code
node scripts/aidev.js next                       # what is required now, and the exact command
node scripts/aidev.js approve                    # shows the ONE pending approval, you type the phrase
```

In VS Code you can run the same two commands from **Terminal > Run Task**: `AIDEV: what is next` and `AIDEV: approve pending`
(`.vscode/tasks.json`). The task opens the integrated terminal and runs `node scripts/aidev.js approve`; **you** still type the phrase.
The task contains no phrase, no `--attest` and no shortcut.

### What `aidev approve` (no argument) does and does not do
- Finds what is waiting: onboarding (commands and helpers not yet approved or changed since), or the spec / plan / final approval of the active task.
- Exactly one pending: shows it, then asks for the exact phrase `APPROVE <kind> <hash8>`. The phrase is bound to the content hash you were shown. A phrase from an earlier, different document is rejected.
- Nothing pending: says so. More than one pending: **refuses to choose** and lists the command for each. It never approves anything by itself.
- Needs a real terminal. A pipe, a background job, an agent or `--attest` cannot use it. `aidev approve <kind> --attest "..."` is the older, explicit, recorded-as-attested path and is unchanged.
- `security-debt` is never auto-detected here: `node scripts/aidev.js approve security-debt` stays explicit.

## 2. Test helpers: what is generated

For a project whose start command starts PostgreSQL or MongoDB, onboarding also proposes a **test-data definition**. Helpers live in
`workspace/code/tests/helpers/` (seeded from `templates/tests/helpers/`, pushed with the project):

| File | Job |
|---|---|
| `app.js` | the project's login/register routes and pages (`APP.api`, `APP.ui`): authentication and login |
| `api.js` | synthetic users (`aidev-<role>-<id>@example.test`) and authenticated API requests (`apiLogin`, `authed(...).get/post/put/del`); only a local API is accepted |
| `data.js` | **declarative** description of the users table/collection, the synthetic markers and the seed rows. Values only, no code |
| `db.js` | database seed and cleanup. Every operation first proves the database is this task's own |
| `selftest.js` | the validation that preflight runs |

**The model never writes helper code.** It proposes JSON (`.aidev/onboarding/helpers-proposal.json`); platform code
(`node scripts/aidev.js helpers-render --file <json>`) validates it and writes `data.js`. The proposal is rejected when it has:
an engine other than `postgres`/`mongo`; an identifier that is not letters/digits/underscore; a marker other than
`aidev-%`, `%@example.test`, `%@test.test` (so no `%`, no real domain); any host, URL, port or credential field; a URL or secret-looking value in a
seed row; a seed row cleanup could not remove.

Example proposal:
```json
{ "engine": "postgres", "database": "app", "collection": "users", "keyField": "email",
  "markers": ["aidev-%", "%@example.test"],
  "seed": [{ "email": "aidev-seed-1@example.test", "name": "Seed One" }] }
```
For a project loaded before P2: `node scripts/aidev.js helpers-install` copies the missing helper files (never overwrites), then write the JSON and run `helpers-render`.
Adapt `app.js` (`registerPath`, `loginPath`, `body`, `token`, optionally `mePath`) to the real app by hand; it is part of what you approve.

## 3. How the helpers are kept safe

1. **They are not active until you approve them.** The content of all six helper files is inside the onboarding hash. `node scripts/aidev.js onboard-review` lists them (and shows `data.js`); `approve onboarding` approves exactly that content. Change one byte and the approval is invalid: `init` refuses and says what to do. Projects without a configured engine keep their earlier hash, so earlier approvals stay valid.
2. **They are validated, in the task's own isolated runtime, in every preflight** (`helpers` step; the stage cannot advance when it fails): proves the database is task-owned, proves that wrong folder / runtime / task / port are refused, the table exists, seed works, cleanup removes only synthetic rows, cleanup is idempotent (a second run removes nothing), a non-synthetic row survives cleanup, cleanup and seed refuse an unverified database before running any statement, login and an authenticated request work against the task API, and the API is local.
3. **Isolation does not rely on hostnames or secret scanning.** `db.js` ignores every `DATABASE_URL`/`MONGO_*`/`PG*` variable. It connects only to `127.0.0.1` on `AIDEV_DB_PORT`, and it first requires: `AIDEV_RUNTIME` is `task`/`baseline`; `AIDEV_DB_DIR` is exactly `.aidev/tasks/<AIDEV_TASK_ID>/run|run-baseline/db`; and **the live server on that port reports that same data folder** (`SHOW data_directory` / `getCmdLineOpts`). A production or customer database fails the last check even when everything else is spoofed.
4. **They are protected after approval.** The hook refuses agent edits to the helper files, to `.vscode/`, and shell writes aimed at them; `freeze-tests`/`verify` treat them as protected controls; the completion gate has a mandatory `helpers_integrity` item (the worktree's helpers must equal what was approved at `init`).

## 4. When something fails

Every onboarding and preflight failure is classified (`scripts/aidev-classify.js`) and printed as four parts:

```
what failed: The users table/collection does not exist in the task database.
likely why:  The app creates it only through a migration/seed that did not run, or data.js names the wrong table.
what to do:  Make START_CMD run the migrations for the task database, or fix collection in helpers/data.js, then approve again.
command:     node scripts/aidev.js preflight
```

| Code | Typical cause | First command |
|---|---|---|
| `helpers_isolation` | start command does not use `${AIDEV_DB_PORT}` / `${AIDEV_DB_DIR}` | `node scripts/aidev.js preflight` |
| `helpers_config` | invalid `data.js` (identifier, marker, engine) | `node scripts/aidev.js helpers-render --file .aidev/onboarding/helpers-proposal.json` |
| `helpers_schema` | table/collection absent in the task database | `node scripts/aidev.js preflight` |
| `helpers_auth` | `APP.api` does not match the real routes | `node scripts/aidev.js onboard-review` |
| `helpers_data` | seed row missing a required column, cleanup misbehaving | `node scripts/aidev.js helpers-render --file ...` |
| `tool_missing`, `port_in_use`, `database`, `connection_refused`, `browser_missing`, `node_version`, `dependency_missing`, `timeout` | see the printed explanation | `node scripts/aidev.js tools`, `preflight`, `deps` |

`node scripts/aidev.js helpers-check` shows the last helper validation of the active task.

## 5. The trust boundary (read this)

Approvals, helper protection and the hook raise the cost of a mistake or of an agent going outside its role. They are **not tamper-proof against a
determined process running as your own operating-system user**: state lives in your files, and any process you start can run the same commands you can.
We tested whether the Claude Code permission prompt could be a human-only channel: it can be answered programmatically by a model-launched child
`claude -p --permission-prompt-tool`, and the prompt does not exist in headless mode, so it is **not** used. The typed phrase in a real terminal remains the only approval
method; `UserPromptSubmit`, session ids, chat messages and rewritten commands prove nothing about who is typing. Click-based or same-session approval is not implemented.
