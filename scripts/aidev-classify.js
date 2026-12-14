// Failure classification: turn raw test / script / app-log text into one of four classes so the orchestrator
// sends the problem to the right place instead of back to the tester for another round.
//
//   infrastructure  the machine or the runtime is broken (port, database, missing tool, browser, network, timeout)
//   application     the product code is wrong (5xx, uncaught exception in the app, a behavioural assertion failure)
//   test            the test code is wrong (syntax error / missing helper / undefined name inside a spec)
//   security        a dependency advisory or a secret finding
//   unknown         nothing matched: treated like infrastructure for retry limits, never silently "passed"
//
// Pure functions, no I/O, no dependencies. Unit tested in test/aidev-p0.test.js.
'use strict';
const crypto = require('crypto');

const CLASSES = ['infrastructure', 'application', 'test', 'security', 'unknown'];

// Order matters: the first matching rule wins. `when` may also look at the evidence `ctx` ({ source: 'test'|'app'|'script' }).
const RULES = [
  // ---- project test helpers (templates/tests/helpers/selftest.js prints "HELPERS_FAIL <check>: <detail>")
  { cls: 'infrastructure', code: 'helpers_isolation', re: /HELPERS_FAIL (db_owned|db_foreign_rejected|cleanup_refuses_unowned)\b/, hint: 'The test helpers could not PROVE the database belongs to this task, so they refuse to touch it.' },
  { cls: 'infrastructure', code: 'helpers_config', re: /HELPERS_FAIL markers_synthetic\b|helpers: DATA\./, hint: 'helpers/data.js is not a valid, synthetic-only definition.' },
  { cls: 'infrastructure', code: 'helpers_schema', re: /HELPERS_FAIL schema_present\b/, hint: 'The users table/collection named in helpers/data.js does not exist in the task database.' },
  { cls: 'infrastructure', code: 'helpers_auth', re: /HELPERS_FAIL (auth_and_api|api_local_only)\b/, hint: 'Synthetic login or an authenticated request failed against the task API.' },
  { cls: 'infrastructure', code: 'helpers_data', re: /HELPERS_FAIL (seed|cleanup_removes_only_synthetic|cleanup_idempotent|final_cleanup)\b/, hint: 'Seeding or cleaning the synthetic test data did not behave correctly.' },
  { cls: 'infrastructure', code: 'helpers_missing', re: /helpers\/selftest\.js[\s\S]{0,80}(Cannot find|not found|ENOENT)|HELPERS_MISSING/, hint: 'The test helpers are not installed in the project.' },
  // ---- security
  { cls: 'security', code: 'advisory', re: /GHSA-[0-9a-z-]+|npm audit found|found \d+ (high|critical)|REAL FINDING|vulnerabilit(y|ies) \(|new (high|critical) advisor/i, hint: 'A dependency advisory: report it to the human; it is never waived automatically.' },
  { cls: 'security', code: 'secret', re: /possible secret in|an \.env file is tracked|SECURITY CHECK FAILED/i, hint: 'A secret or tracked .env file in the change: remove it; this is never an infrastructure problem.' },
  // ---- infrastructure (most specific first)
  { cls: 'infrastructure', code: 'port_in_use', re: /EADDRINUSE|address already in use|port \d+ is (already )?(in use|used by)/i, hint: 'A port is held by another program or runtime. Preflight re-allocates ports; a hard-coded port in START_CMD must use ${AIDEV_BACKEND_PORT}/${PORT}/${AIDEV_DB_PORT}.' },
  { cls: 'infrastructure', code: 'tool_missing', re: /(initdb|pg_ctl|postgres|mongod|mongosh|psql|createdb|redis-server)(:| ).{0,40}(command not found|not found|No such file)|command not found: (initdb|pg_ctl|mongod|psql|createdb)|(initdb|pg_ctl|mongod|createdb|psql): (command )?not found/i, hint: 'A database executable is not on PATH. Run: node scripts/aidev.js tools (it searches the usual install folders) or set AIDEV_PG_BIN / AIDEV_MONGO_BIN.' },
  { cls: 'infrastructure', code: 'command_missing', re: /: command not found|\bsh: \d+: \S+: not found|ENOENT.*spawn/i, hint: 'A program the command needs is not installed.' },
  { cls: 'infrastructure', code: 'database', re: /MongoServerSelectionError|MongoNetworkError|PrismaClientInitializationError|Can't reach database server|password authentication failed|database "[^"]*" does not exist|role "[^"]*" does not exist|could not connect to server|the database system is (starting up|shutting down)|SequelizeConnectionRefusedError|ER_ACCESS_DENIED|connection to server .* failed/i, hint: 'The database is not reachable. Check the runtime database port/folder with: node scripts/aidev.js preflight.' },
  { cls: 'infrastructure', code: 'browser_missing', re: /browserType\.launch|Executable doesn't exist|Failed to launch|Please run the following command to download new browsers|playwright install/i, hint: 'The Playwright browser or its system libraries are missing: npx playwright install chromium (and, once, sudo npx playwright install-deps).' },
  { cls: 'infrastructure', code: 'node_version', re: /Unsupported engine|requires Node(\.js)? (version )?(>=?|\^)?\s?\d+|Playwright requires Node|ERR_REQUIRE_ESM|SyntaxError: Unexpected token '\?\?='/i, hint: 'The Node.js version is too old for the project or for Playwright (Node 20+, 22 recommended).' },
  { cls: 'infrastructure', code: 'resources', re: /ENOSPC|no space left on device|EMFILE|too many open files|JavaScript heap out of memory|Cannot allocate memory/i, hint: 'The machine is out of disk, file handles or memory.' },
  { cls: 'infrastructure', code: 'timeout', re: /timed out after \d+|exit(ed)? (status|code) 124\b|step timeout|ETIMEDOUT/i, hint: 'A step exceeded its time limit (AIDEV_STEP_TIMEOUT_S). Check the app/database logs before retrying.' },
  { cls: 'infrastructure', code: 'connection_refused', re: /ECONNREFUSED|connect ECONNREFUSED|net::ERR_CONNECTION|ERR_CONNECTION_REFUSED|did not answer on/i, hint: 'Nothing is listening: the app/API/database did not start. Do NOT send this to the tester; run preflight.' },
  { cls: 'infrastructure', code: 'network', re: /ENOTFOUND|ECONNRESET|EAI_AGAIN|net::ERR_|socket hang up|fetch failed|getaddrinfo/i, hint: 'A network error (registry, DNS or local socket).' },
  { cls: 'infrastructure', code: 'dependency_missing', re: /Cannot find module '(?![.\/])[^']+'|MODULE_NOT_FOUND(?![\s\S]{0,200}\.spec\.)|node_modules.*(not found|missing)|Cannot find package '[^']+'/i, hint: 'A package is not installed in this checkout: node scripts/aidev.js deps installs every nested package.' },
  { cls: 'infrastructure', code: 'browser_closed', re: /Target page, context or browser has been closed|has been closed/i, hint: 'The browser crashed or was closed.' },
  // ---- test code
  { cls: 'test', code: 'bad_import', re: /Cannot find module '\.{1,2}\/[^']*'/i, hint: 'A test imports a helper/file that does not exist: the tester must fix it.' },
  { cls: 'test', code: 'syntax', re: /SyntaxError[\s\S]{0,400}\.spec\.[jt]s|\.spec\.[jt]s[\s\S]{0,200}SyntaxError/i, hint: 'A spec file has a syntax error: the tester must fix it.' },
  { cls: 'test', code: 'no_tests', re: /No tests found|Error: no tests|did not run on the baseline/i, hint: 'The test run found no tests: wrong file name or filter.' },
  { cls: 'test', code: 'test_bug', re: /(ReferenceError|TypeError): [^\n]*(is not defined|is not a function|Cannot read propert)[\s\S]{0,300}\.spec\.[jt]s|\.spec\.[jt]s[\s\S]{0,300}(ReferenceError|TypeError): [^\n]*(is not defined|is not a function)/i, hint: 'A programming error inside the test: the tester must fix it.' },
  // ---- application
  { cls: 'application', code: 'server_error', re: /Received:?\s*(\[[^\]]*\b)?5\d\d\b|status(Code)?\W+5\d\d\b|HTTP\/\d\.\d\W+5\d\d|Internal Server Error/i, hint: 'The server answered 5xx. Look at the app log: this is application behaviour, not tester work.' },
  { cls: 'application', code: 'uncaught', re: /UnhandledPromiseRejection|Uncaught (Exception|TypeError|ReferenceError)|unhandled rejection|\bat .*\/(src|server|backend|app|lib)\//i, hint: 'The application threw an exception.' },
  { cls: 'application', code: 'missing_element', re: /waiting for (getBy[A-Za-z]*\(|locator\()/i, hint: 'The expected UI element is not there: behaviour (expected on the baseline, a defect after implementation).' },
  { cls: 'application', code: 'assertion', re: /expect\(|AssertionError|\bExpected\b[\s\S]{0,200}\bReceived\b|toBe|toEqual|toHave|toContain|toMatch/i, hint: 'A behavioural assertion failed.' },
];

// Strip everything volatile so the same failure on another port/run/path has the same signature.
function normalize(text) {
  return (String(text || '').split('\n').find((l) => l.trim()) || '').replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b\d{2,6}\b/g, 'N').replace(/(\/[\w.@-]+)+/g, '/P').replace(/[0-9a-f]{7,40}/gi, 'H').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function classify(text, ctx = {}) {
  const t = String(text || '');
  if (!t.trim()) return { class: 'unknown', code: 'empty', hint: 'No output to classify.', signature: 'unknown:empty:' };
  for (const r of RULES) {
    if (r.re.test(t)) {
      // a Cannot-find-module / SyntaxError that comes from the app's own source is application code, not infrastructure
      return { class: r.cls, code: r.code, hint: r.hint, signature: `${r.cls}:${r.code}:${crypto.createHash('sha1').update(normalize(t)).digest('hex').slice(0, 10)}` };
    }
  }
  return { class: 'unknown', code: 'unrecognised', hint: 'Not recognised: read the log before deciding who fixes it.', signature: `unknown:unrecognised:${crypto.createHash('sha1').update(normalize(t)).digest('hex').slice(0, 10)}` };
}

// Where does the work go? (used in the printed "next:" lines and in the skill)
const OWNER = { infrastructure: 'the platform/environment: fix it and re-run "node scripts/aidev.js preflight" (do NOT reopen tests or ask the developer)', application: 'the developer (or, at the baseline, the expected missing behaviour)', test: 'the tester (aidev reopen tests)', security: 'the human (dependency advisories are never waived automatically)', unknown: 'whoever reads the log first; treated like infrastructure for retry limits' };

// What a human needs: what failed, why it most likely failed, what to do, and the exact command. Keyed by classifier code.
const FIX = {
  port_in_use: { what: 'A port the task needs is already taken.', why: 'Another program (or a stale runtime) listens on it, or START_CMD hard-codes a port.', todo: 'Let preflight re-allocate ports; if START_CMD hard-codes one, use ${PORT:-..} / ${AIDEV_BACKEND_PORT:-..} / ${AIDEV_DB_PORT:-..} in config/projects/<project>.env.', cmd: 'node scripts/aidev.js preflight' },
  tool_missing: { what: 'A database program (PostgreSQL or MongoDB) was not found.', why: 'It is not installed, or installed outside PATH (for example /usr/lib/postgresql/<n>/bin).', todo: 'Install it, or point the platform at its folder with AIDEV_PG_BIN / AIDEV_MONGO_BIN (or EXTRA_PATH in config/projects/<project>.env).', cmd: 'node scripts/aidev.js tools' },
  database: { what: 'The task database is not reachable.', why: 'It did not start (see the database log), or the app uses a fixed host/port instead of ${AIDEV_DB_PORT}.', todo: 'Read the database log under .aidev/tasks/<task>/run/db, fix START_CMD, then re-run preflight.', cmd: 'node scripts/aidev.js preflight' },
  connection_refused: { what: 'Nothing is listening on the expected port.', why: 'The app, API or database did not start or crashed at start-up.', todo: 'Read the app log, fix the start command, and re-run preflight. Do not send this to the tester.', cmd: 'node scripts/aidev.js preflight' },
  browser_missing: { what: 'The Playwright browser is missing.', why: 'Browsers (or their system libraries) were never installed on this machine.', todo: 'Install Chromium once; system libraries need your sudo password.', cmd: 'cd workspace/code/tests && npx playwright install chromium' },
  node_version: { what: 'The Node.js version is too old.', why: 'Playwright and the platform need Node 20+ (22 recommended).', todo: 'Switch Node (for example nvm use 22) and run again.', cmd: 'nvm use 22' },
  dependency_missing: { what: 'A package is not installed in the checkout.', why: 'A nested package folder (frontend/backend) was not installed.', todo: 'Install every nested package.', cmd: 'node scripts/aidev.js deps' },
  timeout: { what: 'A step exceeded its time limit.', why: 'A hung process, a slow install, or a limit that is too small for this project.', todo: 'Check the logs; raise AIDEV_STEP_TIMEOUT_S only if the step is genuinely slow.', cmd: 'node scripts/aidev.js preflight' },
  helpers_isolation: { what: 'The test helpers refused to use the database.', why: 'They could not prove it is this task\'s own database (wrong port/folder/runtime, or the server reports a different data folder).', todo: 'START_CMD must start the database with --port ${AIDEV_DB_PORT} and data in ${AIDEV_DB_DIR}; the helpers never use a host, URL or password from the environment.', cmd: 'node scripts/aidev.js preflight' },
  helpers_config: { what: 'helpers/data.js is not valid.', why: 'An unsupported engine, an unsafe identifier, or a marker that could match real data.', todo: 'Correct the proposal and render it again (only PostgreSQL/MongoDB; markers only aidev-%, %@example.test, %@test.test).', cmd: 'node scripts/aidev.js helpers-render --file .aidev/onboarding/helpers-proposal.json' },
  helpers_schema: { what: 'The users table/collection does not exist in the task database.', why: 'The app creates it only through a migration/seed that did not run, or data.js names the wrong table.', todo: 'Make START_CMD run the migrations for the task database, or fix collection in helpers/data.js, then approve again.', cmd: 'node scripts/aidev.js preflight' },
  helpers_auth: { what: 'Synthetic login failed.', why: 'The routes in helpers/app.js (APP.api) do not match this app, or the API refused the synthetic user.', todo: 'Correct APP.api (registerPath/loginPath/body/token) in the project helpers, review and approve onboarding again.', cmd: 'node scripts/aidev.js onboard-review' },
  helpers_data: { what: 'Seed or cleanup misbehaved.', why: 'The table has columns the seed rows do not satisfy, or cleanup did not remove only synthetic rows.', todo: 'Fix the seed rows/markers in helpers/data.js and render again.', cmd: 'node scripts/aidev.js helpers-render --file .aidev/onboarding/helpers-proposal.json' },
  helpers_missing: { what: 'The test helpers are not installed in the project.', why: 'The project was loaded before helpers existed.', todo: 'Install the missing helper templates (nothing is overwritten) and review them.', cmd: 'node scripts/aidev.js helpers-install' },
};
const fixFor = (code) => FIX[code] || null;
// four-part message: what failed, why, what to do, exact command
const fourPart = (what, why, todo, cmd) => [`what failed: ${what}`, `likely why:  ${why}`, `what to do:  ${todo}`, ...(cmd ? [`command:     ${cmd}`] : [])].join('\n');

module.exports = { fixFor, fourPart, FIX, classify, normalize, CLASSES, OWNER, RULES };
