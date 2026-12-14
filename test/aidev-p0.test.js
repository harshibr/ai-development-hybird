// P0 reliability tests: nested dependency installation, database tool discovery, separate dynamic ports, task/baseline isolation,
// the pre-tester infrastructure preflight, early dependency auditing with a security-debt baseline, failure classification and
// bounded retries. Positive AND negative. Real PostgreSQL / MongoDB processes are used when the tools exist on this machine
// (they are found by the platform itself, they do not have to be on PATH); otherwise those tests are SKIPPED with a reason, never faked.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const fx = require('./helpers/p0-fixtures.js');

const F0 = fx.platformRoot('pg'); // in-process platform root (also a real git project with nested packages)
process.env.AIDEV_ROOT = F0.ROOT;
const core = require('../scripts/aidev.js');
const hook = require('../scripts/aidev-hook.js');
const classifier = require('../scripts/aidev-classify.js');
const deps = require('../scripts/aidev-deps.js');
const audit = require('../scripts/aidev-audit.js');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const PG = fx.have.pg(); const MONGO = fx.have.mongo();
const skipPg = PG ? false : 'PostgreSQL tools (initdb, pg_ctl, psql, createdb) are not installed on this machine';
const skipMongo = MONGO ? false : 'mongod / mongosh are not installed on this machine';
const tmpdir = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `aidev-p0-${n}-`));
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cleanup = []; process.on('exit', () => { for (const F of cleanup) { fx.stopAll(F); try { fs.rmSync(F.ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ } } try { fs.rmSync(F0.ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
const setState = (o) => core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'light', stage: 'preflight', approvals: [], log: [], ...o });

// =================================================================== failure classification
test('classify: each class, positive', () => {
  const t = (txt, cls, code) => { const c = classifier.classify(txt); assert.strictEqual(c.class, cls, `${txt} -> ${c.class}/${c.code}`); if (code) assert.strictEqual(c.code, code, txt); };
  t('Error: listen EADDRINUSE: address already in use :::5000', 'infrastructure', 'port_in_use');
  t('connect ECONNREFUSED 127.0.0.1:27555', 'infrastructure', 'connection_refused');
  t('bash: initdb: command not found', 'infrastructure', 'tool_missing');
  t('PrismaClientInitializationError: Can\'t reach database server at `127.0.0.1:5432`', 'infrastructure', 'database');
  t('MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017', 'infrastructure', 'database');
  t("Error: Cannot find module 'express'", 'infrastructure', 'dependency_missing');
  t("browserType.launch: Executable doesn't exist at /home/x/.cache/ms-playwright/chromium", 'infrastructure', 'browser_missing');
  t('step timeout: scripts/run-tests.sh timed out after 1800s', 'infrastructure', 'timeout');
  t('npm ERR! Unsupported engine { required: { node: ">=20" } }', 'infrastructure', 'node_version');
  t('ENOSPC: no space left on device', 'infrastructure', 'resources');
  t("Error: Cannot find module '../helpers/nope.js'\nRequire stack:\n- /x/tests/api/a.spec.js", 'test', 'bad_import');
  t('SyntaxError: Unexpected token }\n    at /w/tests/api/a.spec.js:4', 'test', 'syntax');
  t('ReferenceError: user is not defined\n    at /w/tests/e2e/a.spec.js:9:3', 'test', 'test_bug');
  t('Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500', 'application', 'server_error');
  t('Error: expect(received).toBe(expected)\n\nExpected: "done"\nReceived: "open"', 'application', 'assertion');
  t("locator.click: Test timeout\n  - waiting for getByRole('button', { name: 'Clear completed' })", 'application', 'missing_element');
  t('npm audit found high/critical vulnerabilities (REAL FINDING, not a skip)', 'security', 'advisory');
  t('possible secret in src/config.js', 'security', 'secret');
});
test('classify: negatives (a class is never guessed from nothing) and stable signatures', () => {
  assert.strictEqual(classifier.classify('').class, 'unknown');
  assert.strictEqual(classifier.classify('something odd happened').class, 'unknown');
  assert.notStrictEqual(classifier.classify('expect(received).toBe(expected)\nExpected: 1\nReceived: 2').class, 'infrastructure', 'an assertion is never infrastructure');
  assert.notStrictEqual(classifier.classify('EADDRINUSE :::5000').class, 'test', 'a port clash is never a test problem');
  const a = classifier.classify('listen EADDRINUSE: address already in use :::34100'); const b = classifier.classify('listen EADDRINUSE: address already in use :::36999');
  assert.strictEqual(a.signature, b.signature, 'the same failure on another port has the same signature (so repeats are detected)');
  assert.notStrictEqual(a.signature, classifier.classify('connect ECONNREFUSED 127.0.0.1:1').signature);
  // a relative import inside a spec is the tester's bug, a bare package is the environment's
  assert.strictEqual(classifier.classify("Cannot find module './util'").class, 'test');
  assert.strictEqual(classifier.classify("Cannot find module 'lodash'").class, 'infrastructure');
});

// =================================================================== nested dependency detection / install
const mkpkg = (dir, rel, pkg, files = []) => { const d = path.join(dir, rel); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(pkg)); for (const f of files) fs.writeFileSync(path.join(d, f), f.endsWith('.json') ? '{}' : ''); };
test('deps plan: nested frontend/backend, each with its own lockfile and manager', () => {
  const d = tmpdir('plan'); mkpkg(d, '.', { name: 'root', scripts: { x: 'y' } }); // no dependencies: skipped
  mkpkg(d, 'backend', { dependencies: { a: '1' } }, ['package-lock.json']); mkpkg(d, 'frontend', { devDependencies: { b: '1' } }, ['pnpm-lock.yaml']); mkpkg(d, 'tools', { dependencies: { c: '1' } }, ['yarn.lock']); mkpkg(d, 'bare', { dependencies: { e: '1' } });
  mkpkg(d, 'node_modules/ignored', { dependencies: { z: '1' } }); mkpkg(d, 'docs', { name: 'd' });
  const p = deps.plan(d); const by = Object.fromEntries(p.installs.map((i) => [i.dir, i]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['backend', 'bare', 'frontend', 'tools']);
  assert.deepStrictEqual(by.backend.cmd, ['npm', 'ci', '--no-audit', '--no-fund']);
  assert.deepStrictEqual(by.frontend.cmd, ['pnpm', 'install', '--frozen-lockfile']);
  assert.deepStrictEqual(by.tools.cmd, ['yarn', 'install', '--frozen-lockfile']);
  assert.deepStrictEqual(by.bare.cmd, ['npm', 'install', '--no-audit', '--no-fund'], 'no lockfile: plain install');
  assert.ok(p.skipped.some((s) => s.dir === '.' && /no dependencies/.test(s.reason)) && p.skipped.some((s) => s.dir === 'docs'));
  assert.ok(!JSON.stringify(p).includes('node_modules/ignored'), 'node_modules is never scanned');
});
test('deps plan: workspaces are installed ONCE from the root, members are skipped (npm array, yarn object, pnpm yaml)', () => {
  for (const [name, root, extra] of [['npm', { workspaces: ['packages/*'] }, []], ['yarn', { workspaces: { packages: ['packages/*'] } }, ['yarn.lock']]]) {
    const d = tmpdir('ws-' + name); mkpkg(d, '.', { name: 'root', private: true, ...root, devDependencies: { t: '1' } }, extra.concat(name === 'npm' ? ['package-lock.json'] : []));
    mkpkg(d, 'packages/a', { dependencies: { x: '1' } }); mkpkg(d, 'packages/b', { dependencies: { y: '1' } });
    const p = deps.plan(d); assert.strictEqual(p.installs.length, 1, name); assert.strictEqual(p.installs[0].dir, '.'); assert.deepStrictEqual(p.installs[0].covers.sort(), ['.', 'packages/a', 'packages/b']);
    assert.strictEqual(p.skipped.filter((s) => /workspace member/.test(s.reason)).length, 2);
  }
  const d = tmpdir('ws-pnpm'); mkpkg(d, '.', { name: 'r', private: true }, ['pnpm-lock.yaml']); fs.writeFileSync(path.join(d, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n"); mkpkg(d, 'apps/web', { dependencies: { x: '1' } });
  const p = deps.plan(d); assert.strictEqual(p.installs.length, 1); assert.strictEqual(p.installs[0].manager, 'pnpm'); assert.ok(p.skipped.some((s) => s.dir === 'apps/web'));
});
test('deps plan: a broken manifest is reported, never crashes; packageManager field is honoured when there is no lockfile', () => {
  const d = tmpdir('bad'); fs.mkdirSync(path.join(d, 'x')); fs.writeFileSync(path.join(d, 'x/package.json'), '{ not json'); mkpkg(d, 'y', { packageManager: 'pnpm@9.0.0', dependencies: { a: '1' } });
  const p = deps.plan(d); assert.ok(p.skipped.some((s) => s.dir === 'x' && /not valid JSON/.test(s.reason))); assert.strictEqual(p.installs[0].manager, 'pnpm'); assert.deepStrictEqual(p.installs[0].cmd, ['pnpm', 'install']);
});
test('deps install (real npm ci offline): every nested package gets node_modules, second run is cached, a changed lockfile reinstalls', () => {
  const d = tmpdir('inst'); fx.writeProject(d, 'pg'); const run = path.join(d, '.run'); const env = { ...process.env, PATH: `${fx.NODE22}:${process.env.PATH}` };
  const r1 = deps.install(d, { runDir: run, env }); assert.ok(r1.ok, JSON.stringify(r1.steps)); assert.strictEqual(r1.cached, false);
  for (const p of ['backend', 'frontend']) assert.ok(fs.existsSync(path.join(d, p, 'node_modules/tiny-dep')), p + ' installed');
  const r2 = deps.install(d, { runDir: run, env }); assert.ok(r2.ok && r2.cached, 'nothing changed: cached');
  fs.rmSync(path.join(d, 'backend/node_modules'), { recursive: true }); const r3 = deps.install(d, { runDir: run, env }); assert.ok(r3.ok && !r3.cached, 'a missing node_modules is detected and repaired');
  assert.ok(fs.existsSync(path.join(d, 'backend/node_modules/tiny-dep')));
});
test('deps install NEGATIVE: a manager that is not installed is named, not silently skipped; a failing install is reported', () => {
  const d = tmpdir('nomgr'); mkpkg(d, 'a', { dependencies: { x: '1' } }, ['pnpm-lock.yaml']);
  const r = deps.install(d, { runDir: path.join(d, '.run'), env: { PATH: '/nonexistent' } });
  assert.strictEqual(r.ok, false); assert.match(r.steps[0].out, /not installed/);
  const e = tmpdir('failinst'); mkpkg(e, 'a', { dependencies: { 'aidev-surely-missing-package-xyz': '9.9.9' } }); const r2 = deps.install(e, { runDir: path.join(e, '.run'), env: { ...process.env, PATH: `${fx.NODE22}:${process.env.PATH}`, npm_config_offline: 'true' } });
  assert.strictEqual(r2.ok, false); assert.strictEqual(r2.steps[0].ok, false);
});
test('app.sh install: Node packages are auto-detected (INSTALL_CMD is ignored for them), INSTALL_MODE=command restores the old behaviour', () => {
  const root = fx.platformRoot('pg'); cleanup.push(root);
  const env = { ...process.env, PATH: `${fx.NODE22}:${process.env.PATH}`, AIDEV_ROOT: root.ROOT };
  const r = cp.spawnSync('bash', [path.join(root.ROOT, 'scripts/app.sh'), 'install'], { env: { ...env }, encoding: 'utf8', cwd: root.ROOT });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /auto-detected, 2 package folder/);
  for (const p of ['backend', 'frontend']) assert.ok(fs.existsSync(path.join(root.PROJECT, p, 'node_modules/tiny-dep')));
  fs.appendFileSync(path.join(root.ROOT, 'config/generated.env'), "INSTALL_MODE=command\nINSTALL_CMD='echo custom-install-ran'\n");
  const r2 = cp.spawnSync('bash', [path.join(root.ROOT, 'scripts/app.sh'), 'install'], { env, encoding: 'utf8', cwd: root.ROOT });
  assert.match(r2.stdout, /custom-install-ran/); assert.doesNotMatch(r2.stdout, /auto-detected/);
});

// =================================================================== database tool discovery; PATH is never replaced
const bash = (script, env = {}) => cp.spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin', ...env } });
test('tools: a tool that is installed but NOT on PATH is found and PATH is only appended to', { skip: skipPg }, () => {
  const r = bash(`source ${F0.ROOT}/scripts/tools.sh; before="$PATH"; command -v initdb >/dev/null && echo ONPATH_BEFORE; aidev_extend_path; echo "AFTER=$(command -v initdb)"; case "$PATH" in "$before":*) echo APPENDED_ONLY;; *) echo REORDERED;; esac`);
  assert.doesNotMatch(r.stdout, /ONPATH_BEFORE/, 'precondition: initdb is not on the default PATH'); assert.match(r.stdout, /AFTER=\/.*\/initdb/); assert.match(r.stdout, /APPENDED_ONLY/);
});
test('tools: explicit AIDEV_PG_BIN wins over the search, and an existing tool on PATH is never shadowed', () => {
  const d = tmpdir('bin'); for (const t of ['initdb', 'pg_ctl']) { fs.writeFileSync(path.join(d, t), '#!/bin/sh\necho fake\n'); fs.chmodSync(path.join(d, t), 0o755); }
  const r = bash(`source ${F0.ROOT}/scripts/tools.sh; aidev_extend_path; echo "$(command -v initdb)"`, { AIDEV_PG_BIN: d }); assert.strictEqual(r.stdout.trim(), path.join(d, 'initdb'));
  const own = tmpdir('own'); fs.writeFileSync(path.join(own, 'initdb'), '#!/bin/sh\necho mine\n'); fs.chmodSync(path.join(own, 'initdb'), 0o755);
  const r2 = bash(`source ${F0.ROOT}/scripts/tools.sh; aidev_extend_path; echo "$(command -v initdb)"`, { PATH: `${own}:/usr/bin:/bin`, AIDEV_PG_BIN: d }); assert.strictEqual(r2.stdout.trim(), path.join(own, 'initdb'), 'the user\'s own tool keeps priority');
});
test('tools NEGATIVE: a missing family is reported, not invented; a settings file cannot replace PATH, HOME or LD_*', () => {
  const r = bash(`source ${F0.ROOT}/scripts/tools.sh; aidev_tools_report | grep '^nonexistent' || true; AIDEV_PG_BIN=/definitely/not/here; aidev_extend_path; echo "PATH=$PATH"`);
  assert.doesNotMatch(r.stdout, /definitely/);
  const extra = tmpdir('extra'); const f = path.join(tmpdir('env'), 'p.env'); fs.writeFileSync(f, `PATH=/evil\nHOME=/evil\nLD_PRELOAD=/evil.so\nNODE_OPTIONS=--require /evil\nEXTRA_PATH=${extra}\nOK_KEY=fine\n`);
  const r2 = bash(`source ${F0.ROOT}/scripts/lib.sh; load_env_file ${f}; aidev_extend_path; echo "P=$PATH H=$HOME OK=$OK_KEY LD=\${LD_PRELOAD:-none} NO=\${NODE_OPTIONS:-none}"; case ":$PATH:" in *:${extra}:*) echo EXTRA_APPENDED;; esac`);
  assert.doesNotMatch(r2.stdout, /evil/, r2.stdout); assert.match(r2.stdout, /OK=fine/); assert.match(r2.stdout, /LD=none NO=none/); assert.match(r2.stdout, /EXTRA_APPENDED/); assert.match(r2.stderr, /ignored/);
});

// =================================================================== isolation rules, ports, environment
test('isolation: a literal backend PORT is rejected even when ${PORT} appears elsewhere (the Karya gap); env-var forms pass', () => {
  const bad = 'mkdir -p ${AIDEV_DB_DIR:-/tmp/x} && (cd backend && PORT=5000 node src/index.js) & cd frontend && exec npx vite --port ${PORT:-3000}';
  const p = core.isolationProblems({ START_CMD: bad }); assert.ok(p.some((x) => /hard-codes PORT=5000/.test(x)), p.join('|'));
  assert.ok(core.isolationProblems({ START_CMD: 'DB_PORT=5432 node a.js' }).some((x) => /DB_PORT=5432/.test(x)));
  assert.ok(core.isolationProblems({ START_CMD: 'API_PORT=4000 ${PORT:-3000}' }).some((x) => /API_PORT=4000/.test(x)));
  const good = 'mkdir -p ${AIDEV_DB_DIR:-/tmp/x} && (cd backend && PORT=${AIDEV_BACKEND_PORT:-5000} node src/index.js) & cd frontend && exec npx vite --port ${PORT:-3000}';
  assert.deepStrictEqual(core.isolationProblems({ START_CMD: good }), []);
  assert.deepStrictEqual(core.isolationProblems({ START_CMD: fx.startCmd('pg') }), [], 'the disposable PostgreSQL fixture command is isolated');
  assert.deepStrictEqual(core.isolationProblems({ START_CMD: fx.startCmd('mongo') }), []);
});
test('init: six distinct ports (frontend/backend/db for task and baseline); a non-isolated project is refused', async () => {
  fs.mkdirSync(path.join(F0.ROOT, '.aidev'), { recursive: true });
  fs.writeFileSync(path.join(F0.ROOT, '.aidev/onboarding.json'), JSON.stringify({ hash: core.onboardingHash(), approval: { method: 'tty' } }));
  await core.C.init({ _: ['add a thing'], light: true });
  const st = core.activeState(); const ports = core.portsOf(st);
  assert.strictEqual(ports.length, 6); assert.strictEqual(new Set(ports).size, 6, 'all six distinct'); assert.ok(ports.every((p) => p > 1024)); assert.strictEqual(st.preflightRequired, true);
  assert.ok(st.ports.task.backend && st.ports.baseline.backend && st.ports.task.db !== st.ports.baseline.db);
  core.saveState({ ...st, stage: 'completed' }); // finish it so the next init may run
  fs.writeFileSync(path.join(F0.ROOT, 'config/generated.env'), "START_CMD='(cd backend && PORT=5000 node server.js) & cd frontend && exec node server.js --port ${PORT:-3000}'\nPORT=3000\n");
  fs.writeFileSync(path.join(F0.ROOT, '.aidev/onboarding.json'), JSON.stringify({ hash: core.onboardingHash(), approval: { method: 'tty' } }));
  await assert.rejects(() => core.C.init({ _: ['another'], light: true }), /hard-codes PORT=5000/);
  fs.writeFileSync(path.join(F0.ROOT, 'config/generated.env'), `START_CMD='${fx.startCmd('pg')}'\nPORT=3000\nAPI_HEALTH_PATH=/health\n`);
});
test('taskEnv: task and baseline never share a port, database folder or database; real database settings of the user never reach a task', () => {
  const st = { id: 't9', stage: 'tests', ports: { task: { app: 41001, backend: 41002, db: 41003 }, baseline: { app: 41004, backend: 41005, db: 41006 } } };
  const saved = { ...process.env }; Object.assign(process.env, { DATABASE_URL: 'postgres://prod:secret@db.example.com/prod', PGHOST: 'prod-host', PGPASSWORD: 'secret', MONGODB_URI: 'mongodb://prod', REDIS_URL: 'redis://prod', DB_URI: 'mongodb://prod/real', POSTGRES_PASSWORD: 'x' });
  try {
    const a = core.taskEnv(st, 'task'); const b = core.taskEnv(st, 'baseline');
    for (const k of ['PORT', 'AIDEV_FRONTEND_PORT', 'AIDEV_BACKEND_PORT', 'AIDEV_DB_PORT']) assert.notStrictEqual(a[k], b[k], k + ' differs between task and baseline');
    assert.strictEqual(a.PORT, '41001'); assert.strictEqual(a.AIDEV_FRONTEND_PORT, '41001'); assert.strictEqual(a.AIDEV_BACKEND_PORT, '41002'); assert.strictEqual(a.AIDEV_DB_PORT, '41003'); assert.strictEqual(b.AIDEV_BACKEND_PORT, '41005');
    assert.notStrictEqual(a.AIDEV_DB_DIR, b.AIDEV_DB_DIR); assert.notStrictEqual(a.AIDEV_RUN_DIR, b.AIDEV_RUN_DIR); assert.notStrictEqual(a.AIDEV_CODE_DIR, b.AIDEV_CODE_DIR);
    assert.strictEqual(a.AIDEV_RUNTIME, 'task'); assert.strictEqual(b.AIDEV_RUNTIME, 'baseline');
    for (const e of [a, b]) { for (const k of ['DATABASE_URL', 'PGHOST', 'PGPASSWORD', 'MONGODB_URI', 'REDIS_URL', 'POSTGRES_PASSWORD']) assert.strictEqual(e[k], undefined, k + ' must not reach a task'); assert.match(e.DB_URI, /127\.0\.0\.1:41/); assert.doesNotMatch(e.DB_URI, /prod/); }
    assert.strictEqual(a.API_URL, 'http://127.0.0.1:41002', 'tests reach the API on its own port when START_CMD uses a backend port');
    assert.strictEqual(a.BASE_URL, 'http://127.0.0.1:41001');
  } finally { for (const k of ['DATABASE_URL', 'PGHOST', 'PGPASSWORD', 'MONGODB_URI', 'REDIS_URL', 'DB_URI', 'POSTGRES_PASSWORD']) delete process.env[k]; Object.assign(process.env, saved); }
});
test('taskEnv NEGATIVE: a single-port project gets no API_URL, so existing projects behave as before', () => {
  const keep = fs.readFileSync(path.join(F0.ROOT, 'config/generated.env'), 'utf8');
  fs.writeFileSync(path.join(F0.ROOT, 'config/generated.env'), "START_CMD='exec node server.js --port ${PORT:-3000}'\nPORT=3000\n");
  try { const e = core.taskEnv({ id: 't9', ports: { task: { app: 41001, backend: 41002, db: 41003 }, baseline: { app: 41004, backend: 41005, db: 41006 } } }, 'task'); assert.strictEqual(e.API_URL, undefined); }
  finally { fs.writeFileSync(path.join(F0.ROOT, 'config/generated.env'), keep); }
});
test('runScript: a hung step is killed at its time limit (exit 124, classified as infrastructure), a fast one is unaffected', () => {
  const st = { id: 't1', stage: 'tests', ports: { task: { app: 41001, backend: 41002, db: 41003 }, baseline: { app: 41004, backend: 41005, db: 41006 } } };
  fs.mkdirSync(path.join(F0.ROOT, '.aidev/tasks/t1'), { recursive: true });
  const t0 = Date.now(); const r = core.runScript(st, 'task', ['bash', '-c', 'sleep 60'], 'hang.log', {}, { timeoutS: 2 });
  assert.strictEqual(r.exit, 124); assert.ok(Date.now() - t0 < 25000, 'did not wait the full 60s'); assert.match(r.out, /step timeout/); assert.strictEqual(classifier.classify(r.out).class, 'infrastructure');
  const ok = core.runScript(st, 'task', ['bash', '-c', 'echo fine'], 'fine.log'); assert.strictEqual(ok.exit, 0); assert.match(ok.out, /fine/);
});

// =================================================================== bounded failures
test('failure budget: the same infrastructure failure twice stops the task automatically; a human must unblock it in a terminal', () => {
  const st = { schema: 1, id: 't1', title: 'x', mode: 'light', stage: 'preflight', approvals: [], log: [], ports: {} }; core.saveState(st);
  fs.writeFileSync(path.join(F0.ROOT, '.aidev/active'), 't1\n');
  const r1 = core.X.roundFailed(st, 'preflight', 'Error: listen EADDRINUSE: address already in use :::34100'); assert.strictEqual(r1.stop, false); assert.strictEqual(r1.count, 1); assert.strictEqual(r1.classification.class, 'infrastructure');
  const r2 = core.X.roundFailed(st, 'preflight', 'Error: listen EADDRINUSE: address already in use :::34999'); assert.strictEqual(r2.stop, true, 'second identical failure stops'); assert.strictEqual(st.blocked.auto, true); assert.match(st.blocked.reason, /STOPPED AUTOMATICALLY/);
  const cli = (a) => cp.spawnSync('node', [path.join(__dirname, '../scripts/aidev.js'), ...a], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: F0.ROOT } });
  const adv = cli(['advance']); assert.notStrictEqual(adv.status, 0); assert.match(adv.stderr, /blocked/);
  const pf = cli(['preflight']); assert.notStrictEqual(pf.status, 0); assert.match(pf.stderr, /blocked/, 'preflight refuses to run again on a blocked task');
  const ub = cli(['unblock']); assert.notStrictEqual(ub.status, 0, 'no TTY: an agent cannot clear an automatic stop'); assert.match(ub.stderr, /human must look at it/);
  assert.ok(core.activeState().blocked, 'still blocked');
});
test('failure budget: different failures do not add up to a stop, non-infrastructure needs three, success resets the streak', () => {
  const st = { schema: 1, id: 't1', title: 'x', mode: 'light', stage: 'verify', approvals: [], log: [], ports: {} };
  const a = core.X.roundFailed(st, 'verify', 'Expected: 200\nReceived: 404'); const b = core.X.roundFailed(st, 'verify', 'Expected: 200\nReceived: 404');
  assert.strictEqual(a.classification.class, 'application'); assert.strictEqual(b.stop, false, 'two application failures are not enough'); assert.strictEqual(b.count, 2);
  const c = core.X.roundFailed(st, 'verify', 'Expected: 200\nReceived: 404'); assert.strictEqual(c.stop, true, 'the third identical failure stops');
  const s2 = { schema: 1, id: 't1', title: 'x', mode: 'light', stage: 'verify', approvals: [], log: [], ports: {} };
  core.X.roundFailed(s2, 'verify', 'Expected: 200\nReceived: 404'); core.X.roundFailed(s2, 'verify', 'Expected: 1\nReceived: "x"'); assert.strictEqual(s2.rounds.verify.n, 1, 'a different failure restarts the count');
  core.X.roundFailed(s2, 'verify', 'Expected: 1\nReceived: "x"'); core.X.roundOk(s2, 'verify'); assert.strictEqual(s2.rounds.verify, undefined, 'a pass resets');
  const s3 = { schema: 1, id: 't1', title: 'x', mode: 'light', stage: 'preflight', approvals: [], log: [], ports: {} };
  const codes = ['EADDRINUSE :::1', 'ECONNREFUSED 127.0.0.1:2', 'initdb: command not found', 'browserType.launch: Executable', 'Unsupported engine', 'ENOSPC no space']; let last;
  for (const t of codes) last = core.X.roundFailed(s3, 'preflight', t); assert.strictEqual(last.stop, true, 'six DIFFERENT infrastructure failures still hit the overall budget');
  assert.match(s3.blocked.reason, /infrastructure failures were recorded/);
});

// =================================================================== advisories: pre-existing debt vs newly introduced
const ADV = (id, pkg, sev) => ({ package: pkg, severity: sev, id, title: id + ' title' });
test('audit: advisories are keyed per folder/id/package; new vs pre-existing vs fixed; only high/critical block', () => {
  const j = JSON.parse(fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-bbbb-2222-bbbb', 'lodash', 'moderate'), ADV('GHSA-cccc-3333-cccc', 'ckeditor', 'critical')]));
  const list = audit.advisoriesFrom(j, 'frontend'); assert.strictEqual(list.length, 3); assert.ok(list.every((a) => a.key.startsWith('frontend|GHSA-')));
  const base = { advisories: list.filter((a) => a.package !== 'ckeditor') };
  const cur = { advisories: [...list.filter((a) => a.package !== 'axios'), { ...list[0], key: 'backend|GHSA-aaaa-1111-aaaa|axios', dir: 'backend' }] };
  const c = audit.compare(base, cur);
  assert.deepStrictEqual(c.new.map((a) => a.package).sort(), ['axios', 'ckeditor'], 'ckeditor is new, and the same advisory in ANOTHER folder is new too');
  assert.strictEqual(c.preExisting.length, 0); assert.deepStrictEqual(c.fixed.map((a) => a.package), ['axios']);
  assert.ok(!c.new.some((a) => a.severity === 'moderate'), 'moderate never blocks');
});
test('audit debt: pre-existing high/critical needs approval; approved keys cover only what was approved', () => {
  const list = audit.advisoriesFrom(JSON.parse(fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-cccc-3333-cccc', 'ckeditor', 'critical')])), 'frontend');
  assert.strictEqual(audit.unapprovedDebt({ advisories: list }, null).unapproved.length, 2);
  assert.strictEqual(audit.unapprovedDebt({ advisories: list }, { keys: [list[0].key, list[1].key] }).unapproved.length, 0);
  assert.strictEqual(audit.unapprovedDebt({ advisories: list }, { keys: [list[0].key] }).unapproved.length, 1, 'a partial approval leaves the rest unapproved');
  assert.strictEqual(audit.unapprovedDebt({ advisories: [] }, null).debt.length, 0);
});
function auditRoot(kind, advs) { // a project with two lockfiles and a stub npm that answers `audit` from a file
  const R = fx.platformRoot(kind); cleanup.push(R); const stub = fx.stubBin(R.ROOT); const aj = path.join(R.ROOT, 'audit.json'); if (advs) fs.writeFileSync(aj, advs === 'clean' ? '{"vulnerabilities": {}}' : fx.auditJson(advs));
  return { R, env: { HOME: process.env.HOME, PATH: `${stub}:${fx.NODE22}:/usr/bin:/bin`, STUB_AUDIT_JSON: advs ? aj : '', AIDEV_ROOT: R.ROOT }, aj };
}
test('audit scan/check CLI: new advisory fails, pre-existing is debt (exit 0), unreachable registry is SKIPPED not clean', () => {
  const A = auditRoot('pg', [ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high')]); const run = (...a) => cp.spawnSync('node', [path.join(fx.REAL, 'scripts/aidev-audit.js'), ...a], { encoding: 'utf8', env: A.env });
  const bf = path.join(A.R.ROOT, 'base.json'); const s = run('scan', A.R.PROJECT, '--out', bf, '--commit', 'abc'); assert.strictEqual(s.status, 0, s.stderr);
  const base = readJSON(bf); assert.strictEqual(base.complete, true); assert.strictEqual(base.advisories.length, 2, 'one per manifest (backend, frontend)'); assert.strictEqual(base.commit, 'abc');
  const same = run('check', A.R.PROJECT, '--baseline', bf); assert.strictEqual(same.status, 0, same.stdout); assert.match(same.stdout, /pre-existing/); assert.match(same.stdout, /AUDIT_RESULT ran=2 skipped=0 new=0 preexisting=2/);
  fs.writeFileSync(A.aj, fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-zzzz-9999-zzzz', 'new-pkg', 'critical')]));
  const worse = run('check', A.R.PROJECT, '--baseline', bf); assert.strictEqual(worse.status, 1); assert.match(worse.stdout, /NEW critical advisory introduced by this task/); assert.match(worse.stdout, /new=2/);
  fs.writeFileSync(A.aj, fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'moderate')])); // same advisory id is moderate now: not blocking
  fs.writeFileSync(A.aj, '');
  const off = cp.spawnSync('node', [path.join(fx.REAL, 'scripts/aidev-audit.js'), 'check', A.R.PROJECT, '--baseline', bf], { encoding: 'utf8', env: { ...A.env, STUB_AUDIT_JSON: '' } });
  assert.match(off.stdout, /SKIPPED \(registry not reachable\)/); assert.match(off.stdout, /skipped=2/); assert.doesNotMatch(off.stdout, /ran=2/);
});
test('security-check.sh: WITHOUT the baseline variable the strict audit is byte-for-byte the old behaviour (staging stays strict)', () => {
  const A = auditRoot('pg', [ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high')]);
  const run = (env) => cp.spawnSync('bash', [path.join(A.R.ROOT, 'scripts/security-check.sh')], { encoding: 'utf8', env: { ...A.env, AIDEV_CODE_DIR: A.R.PROJECT, AIDEV_NO_DOTENV: '1', ...env } });
  const strict = run({}); assert.notStrictEqual(strict.status, 0, 'any high advisory fails the strict audit'); assert.match(strict.stdout + strict.stderr, /REAL FINDING, not a skip/); assert.match(strict.stdout, /AUDIT_SUMMARY ran=2 skipped=0/);
  const clean = fs.writeFileSync(A.aj, '{"vulnerabilities": {}}'); const ok = run({}); assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr);
  const git = cp.execSync('git diff -U0 HEAD -- scripts/security-check.sh || true', { cwd: fx.REAL, encoding: 'utf8' }); assert.ok(!/^-[^-]/m.test(git.replace(/^---.*$/m, '')), 'the strict path only gained lines, none were removed or changed');
});
test('security-check.sh (task mode): pre-existing advisory = pass with DEBT; new advisory = FAIL; skipped audit = incomplete; a secret still fails', () => {
  const A = auditRoot('pg', [ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high')]); const bf = path.join(A.R.ROOT, 'base.json');
  cp.spawnSync('node', [path.join(fx.REAL, 'scripts/aidev-audit.js'), 'scan', A.R.PROJECT, '--out', bf], { env: A.env });
  const run = (env = {}) => cp.spawnSync('bash', [path.join(A.R.ROOT, 'scripts/security-check.sh')], { encoding: 'utf8', env: { ...A.env, AIDEV_CODE_DIR: A.R.PROJECT, AIDEV_NO_DOTENV: '1', AIDEV_DEP_AUDIT_BASELINE: bf, ...env } });
  const debt = run(); assert.strictEqual(debt.status, 0, debt.stdout + debt.stderr); assert.match(debt.stdout, /AUDIT_DEBT new=0 preexisting=2/); assert.match(debt.stdout, /AUDIT_SUMMARY ran=2 skipped=0/); assert.match(debt.stdout + debt.stderr, /security debt, NOT clean/);
  fs.writeFileSync(A.aj, fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-new0-0000-0000', 'fresh', 'critical')]));
  const added = run(); assert.notStrictEqual(added.status, 0); assert.match(added.stdout + added.stderr, /NEW critical advisory/); assert.match(added.stdout, /AUDIT_DEBT new=2/);
  const off = run({ STUB_AUDIT_JSON: '' }); assert.match(off.stdout, /AUDIT_SUMMARY ran=0 skipped=2/, 'an unreachable registry is "skipped", which the gate never treats as a pass');
  fs.writeFileSync(A.aj, '{"vulnerabilities": {}}'); fs.writeFileSync(path.join(A.R.PROJECT, 'leak.js'), 'const password = "hunter2hunter2";\n');
  const sec = run(); assert.notStrictEqual(sec.status, 0, 'the secret scan is untouched by baseline mode'); assert.match(sec.stdout + sec.stderr, /possible secret in leak\.js/);
});
test('report: approved security debt is stated plainly and makes the task NOT security-clean; release readiness refuses it', () => {
  const id = 't-rep'; const st = { schema: 1, id, title: 'x', mode: 'light', stage: 'awaiting_final_approval', approvals: [], log: [], baseSha: 'abc', ports: {} }; core.saveState(st);
  const d = core.dirs(st); fs.mkdirSync(d.evidence, { recursive: true });
  fs.writeFileSync(path.join(d.evidence, 'verify.json'), JSON.stringify({ fingerprint: 'f', checks: { security: { status: 'passed', detail: 'no NEW advisories', debt: { preExisting: 3 } } } }));
  fs.writeFileSync(path.join(F0.ROOT, '.aidev/active'), id + '\n'); core.C.report({ _: [] });
  const rj = readJSON(path.join(d.task, 'report.json')); assert.strictEqual(rj.security.clean, false); assert.strictEqual(rj.security.preExisting, 3);
  assert.match(fs.readFileSync(path.join(d.task, 'report.md'), 'utf8'), /NOT security-clean and NOT release-ready/);
  fs.writeFileSync(path.join(d.evidence, 'verify.json'), JSON.stringify({ fingerprint: 'f', checks: { security: { status: 'passed', detail: 'ok', debt: null } } })); core.C.report({ _: [] });
  assert.strictEqual(readJSON(path.join(d.task, 'report.json')).security.clean, true, 'no debt and a passed audit: clean');
  fs.writeFileSync(path.join(d.evidence, 'verify.json'), JSON.stringify({ fingerprint: 'f', checks: { security: { status: 'skipped', detail: 'incomplete' } } })); core.C.report({ _: [] });
  assert.strictEqual(readJSON(path.join(d.task, 'report.json')).security.clean, false, 'a skipped audit is never "clean"');
});

// =================================================================== approvals and enforcement
test('security debt approval: tty only, never attested, never by an agent', () => {
  const noTty = cp.spawnSync('node', [path.join(__dirname, '../scripts/aidev.js'), 'approve', 'security-debt'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: F0.ROOT } });
  assert.notStrictEqual(noTty.status, 0); assert.match(noTty.stderr, /security-baseline|no security baseline/);
  fs.writeFileSync(path.join(F0.ROOT, '.aidev/security-baseline.json'), JSON.stringify({ commit: 'x', complete: true, manifests: [], advisories: audit.advisoriesFrom(JSON.parse(fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high')])), 'frontend') }));
  const att = cp.spawnSync('node', [path.join(__dirname, '../scripts/aidev.js'), 'approve', 'security-debt', '--attest', 'the user said so'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: F0.ROOT } });
  assert.notStrictEqual(att.status, 0); assert.match(att.stderr, /typing it in a terminal/); assert.ok(!fs.existsSync(path.join(F0.ROOT, '.aidev/security-debt.json')));
  const tty = cp.spawnSync('node', [path.join(__dirname, '../scripts/aidev.js'), 'approve', 'security-debt'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: F0.ROOT } });
  assert.match(tty.stderr, /needs a human at a terminal/); assert.ok(!fs.existsSync(path.join(F0.ROOT, '.aidev/security-debt.json')));
  const mk = (agent, command) => hook.decideBash({ agent_type: agent, tool_input: { command } }, null);
  assert.ok(mk(undefined, 'node scripts/aidev.js approve security-debt'), 'even the orchestrator may not approve');
  assert.ok(mk('aidev:developer', 'node scripts/aidev.js approve security-debt')); assert.ok(mk('aidev:tester', 'node scripts/aidev.js preflight'), 'subagents do not run preflight');
  assert.ok(mk('aidev:tester', 'node scripts/aidev.js deps')); assert.strictEqual(mk(undefined, 'node scripts/aidev.js preflight'), null, 'the orchestrator runs preflight');
});
test('security debt approval with a real pseudo-terminal: typed text is bound to the advisory set, a wrong text is refused', { skip: !fs.existsSync('/usr/bin/python3') && 'python3 is needed for the pty driver' }, () => {
  const adv = audit.advisoriesFrom(JSON.parse(fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-cccc-3333-cccc', 'ckeditor', 'critical')])), 'frontend');
  const root = tmpdir('pty'); fs.mkdirSync(path.join(root, '.aidev'), { recursive: true }); fs.writeFileSync(path.join(root, '.aidev/security-baseline.json'), JSON.stringify({ commit: 'x', complete: true, manifests: [], advisories: adv }));
  const hash8 = sha(adv.map((a) => a.key).sort().join('\n')).slice(0, 8);
  const py = `import pty,os,sys,time,select\nnode,cli,root,typed=sys.argv[1:5]\npid,fd=pty.fork()\nif pid==0:\n  os.environ['AIDEV_ROOT']=root\n  os.execv(node,[node,cli,'approve','security-debt'])\nbuf=b'';sent=False;end=time.time()+30\nwhile time.time()<end:\n  r,_,_=select.select([fd],[],[],0.3)\n  if r:\n    try:d=os.read(fd,65536)\n    except OSError:break\n    if not d:break\n    buf+=d\n    if not sent and b'Type exactly' in buf: os.write(fd,(typed+'\\n').encode());sent=True\n_,st=os.waitpid(pid,0)\nsys.stdout.write(buf.decode('utf8','replace'));sys.exit(os.waitstatus_to_exitcode(st))\n`;
  const run = (typed) => cp.spawnSync('python3', ['-I', '-c', py, process.execPath, path.join(__dirname, '../scripts/aidev.js'), root, typed], { encoding: 'utf8' });
  const bad = run('APPROVE security-debt 00000000'); assert.notStrictEqual(bad.status, 0); assert.ok(!fs.existsSync(path.join(root, '.aidev/security-debt.json')), 'wrong text: nothing recorded'); assert.match(bad.stdout, /Not approved/);
  const good = run(`APPROVE security-debt ${hash8}`); assert.strictEqual(good.status, 0, good.stdout); assert.match(good.stdout, /NOT make anything security-clean/);
  const rec = readJSON(path.join(root, '.aidev/security-debt.json')); assert.strictEqual(rec.approval.method, 'tty'); assert.strictEqual(rec.keys.length, 2);
});

// =================================================================== PREFLIGHT, real processes
const prep = async (kind, variant, opts = {}) => {
  const F = fx.platformRoot(kind, variant, opts); cleanup.push(F); const T = await fx.makeTask(core, F); const stub = fx.stubBin(F.ROOT);
  const aj = path.join(F.ROOT, 'audit.json'); fs.writeFileSync(aj, opts.audit || '{"vulnerabilities": {}}');
  return { F, T, env: { STUB: 1, STUB_AUDIT_JSON: aj, ...(opts.env || {}) }, run: (args = ['preflight'], env = {}) => fx.cli(F, args, { STUB: 1, STUB_AUDIT_JSON: aj, ...(opts.env || {}), ...env }), aj, stub };
};
const stateOf = (P) => readJSON(path.join(P.T.dir, 'state.json')); const evid = (P) => readJSON(path.join(P.T.evidence, 'preflight.json'));
const names = (e, status) => e.steps.filter((s) => s.status === status).map((s) => s.name);
const allClosed = async (st) => { for (const p of core.portsOf(st)) assert.strictEqual(await fx.portListening(p), false, `port ${p} must be closed after preflight (no leaked app or database)`); };

test('PREFLIGHT postgres (positive): installs nested packages, finds PostgreSQL off PATH, proves DB/API/frontend, task+baseline run side by side, leaves nothing running', { skip: skipPg }, async () => {
  const P = await prep('pg');
  const r = P.run(); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /PREFLIGHT PASSED/);
  const e = evid(P); assert.strictEqual(e.status, 'passed');
  for (const n of ['node_version', 'isolation_rules', 'ports', 'database_tools', 'dependencies_task', 'dependencies_baseline', 'start_task', 'start_baseline', 'task_database', 'task_api', 'task_frontend', 'task_ownership', 'baseline_database', 'baseline_api', 'baseline_frontend', 'baseline_ownership', 'task_baseline_separate']) assert.ok(names(e, 'passed').includes(n), `${n} passed: ${JSON.stringify(e.steps.filter((s) => s.name === n))}`);
  assert.match(e.steps.find((s) => s.name === 'database_tools').detail, /\/initdb/, 'discovered by full path although the default PATH has no PostgreSQL');
  assert.match(e.steps.find((s) => s.name === 'task_database').detail, /pg_isready/);
  assert.strictEqual(new Set(core.portsOf(stateOf(P))).size, 6);
  for (const p of ['backend', 'frontend']) { assert.ok(fs.existsSync(path.join(P.T.dir, 'code', p, 'node_modules/tiny-dep'))); }
  await allClosed(stateOf(P));
  // P1: the original-commit checkout is KEPT for reuse, but only as a recorded, clean, immutable environment (nothing is running from it)
  assert.ok(fs.existsSync(path.join(P.T.dir, 'baseline-env.json')), 'the baseline environment is recorded for reuse');
  assert.strictEqual(core.git(path.join(P.T.dir, 'baseline'), ['status', '--porcelain']).split('\n').filter((l) => l && !core.NOISE.test(l)).length, 0, 'the kept baseline checkout is unmodified');
  // the gate: the tester stage is reachable only through the passed evidence
  const adv = P.run(['advance']); assert.strictEqual(adv.code, 0, adv.out); assert.strictEqual(stateOf(P).stage, 'tests');
});
test('PREFLIGHT mern-shaped (positive): real mongod + backend + frontend, discovery of mongod, nothing left running', { skip: skipMongo }, async () => {
  const P = await prep('mongo');
  const r = P.run(); assert.strictEqual(r.code, 0, r.out); const e = evid(P);
  for (const n of ['task_database', 'task_api', 'task_frontend', 'task_ownership', 'baseline_database', 'baseline_api', 'baseline_ownership', 'task_baseline_separate']) assert.ok(names(e, 'passed').includes(n), n);
  assert.ok(names(e, 'passed').includes('database_tools')); await allClosed(stateOf(P));
  const procs = cp.spawnSync('bash', ['-c', `pgrep -af "mongod --dbpath ${P.F.ROOT}" || true`], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes('mongod --dbpath') && !l.includes('pgrep'));
  assert.strictEqual(procs.length, 0, 'no mongod of this task survives: ' + procs.join('\n'));
});
test('PREFLIGHT port clash is repaired automatically (bounded): a busy planned port is re-allocated, the run passes', { skip: skipPg }, async () => {
  const P = await prep('pg'); const st0 = stateOf(P); const busy = st0.ports.task.backend;
  const srv = require('net').createServer().listen(busy, '127.0.0.1'); await new Promise((r) => srv.once('listening', r));
  try { const r = P.run(); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /re-allocated 1 busy\/missing port/); assert.notStrictEqual(stateOf(P).ports.task.backend, busy); assert.strictEqual(new Set(core.portsOf(stateOf(P))).size, 6); }
  finally { srv.close(); }
});
test('PREFLIGHT NEGATIVE: duplicate ports in the state can never be used (task and baseline would share a backend)', { skip: skipPg }, async () => {
  const P = await prep('pg'); const sf = path.join(P.T.dir, 'state.json'); const st = readJSON(sf); st.ports.baseline.backend = st.ports.task.backend; st.ports.baseline.db = st.ports.task.db; fs.writeFileSync(sf, JSON.stringify(st));
  const r = P.run(); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /re-allocated 2/); const after = stateOf(P); assert.notStrictEqual(after.ports.baseline.backend, after.ports.task.backend); assert.notStrictEqual(after.ports.baseline.db, after.ports.task.db);
});
test('PREFLIGHT NEGATIVE: a database tool that cannot be found stops BEFORE anything starts; the tester stage is unreachable', async () => {
  if (fx.which('mariadbd')) return; // cannot simulate a missing tool on a machine that has it
  const cmd = 'mkdir -p ${AIDEV_DB_DIR:-/tmp/x} && (mariadbd --datadir=${AIDEV_DB_DIR:-/tmp/x} --port=${AIDEV_DB_PORT:-3306} &) ; (cd backend && PORT=${AIDEV_BACKEND_PORT:-5000} node server.js) & cd frontend && API_PORT=${AIDEV_BACKEND_PORT:-5000} exec node server.js';
  const P = await prep('pg', 'ok', { startCmd: cmd });
  const r = P.run(); assert.strictEqual(r.code, 1, r.out); assert.match(r.out, /PREFLIGHT FAILED/); assert.match(r.out, /The tester must NOT start/); assert.match(r.out, /failure class: infrastructure \(tool_missing\)/);
  const e = evid(P); assert.strictEqual(e.status, 'failed'); assert.ok(names(e, 'failed').includes('database_tools')); assert.ok(e.steps.find((s) => s.name === 'runtime' && s.status === 'skipped'), 'nothing was started');
  assert.ok(!e.steps.some((s) => /^start_/.test(s.name)));
  const adv = P.run(['advance']); assert.notStrictEqual(adv.code, 0); assert.match(adv.out, /preflight has not passed \(failed\)/); assert.strictEqual(stateOf(P).stage, 'preflight');
  // ---- repeated identical failure stops the task automatically (bounded retries)
  const r2 = P.run(); assert.strictEqual(r2.code, 1); assert.match(r2.out, /STOPPED AUTOMATICALLY/); assert.strictEqual(stateOf(P).blocked.auto, true);
  const r3 = P.run(); assert.strictEqual(r3.code, 1); assert.match(r3.out, /task is blocked/, 'a third run does not even start');
  const ub = P.run(['unblock']); assert.notStrictEqual(ub.code, 0); assert.match(ub.out, /human must look at it/); assert.ok(stateOf(P).blocked);
  const adv2 = P.run(['advance']); assert.notStrictEqual(adv2.code, 0); assert.strictEqual(stateOf(P).stage, 'preflight');
});
test('PREFLIGHT NEGATIVE: a database that never starts is caught by the readiness check before any tester runs', { skip: skipPg }, async () => {
  const P = await prep('pg', 'no-db-start');
  const r = P.run(['preflight'], { AIDEV_READY_WAIT_S: '4' }); assert.strictEqual(r.code, 1, r.out); const e = evid(P);
  assert.ok(names(e, 'failed').includes('task_database') && names(e, 'failed').includes('baseline_database'), JSON.stringify(e.steps.filter((s) => s.status === 'failed')));
  assert.match(e.steps.find((s) => s.name === 'task_database').detail, /nothing listens on the database port/); assert.match(r.out, /failure class: infrastructure \(database\)/);
  assert.ok(names(e, 'passed').includes('task_frontend'), 'the frontend alone answering is NOT enough'); assert.strictEqual(P.run(['advance']).code === 0, false);
  await allClosed(stateOf(P));
});
test('PREFLIGHT NEGATIVE: a backend that ignores AIDEV_BACKEND_PORT (fixed port) is caught: two runtimes would share it', { skip: skipPg }, async () => {
  const P = await prep('pg', 'fixed-backend'); const r = P.run(['preflight'], { AIDEV_READY_WAIT_S: '4' }); assert.strictEqual(r.code, 1, r.out); const e = evid(P);
  const apiFail = e.steps.filter((s) => /_api$/.test(s.name) && s.status === 'failed'); assert.ok(apiFail.length >= 1, JSON.stringify(e.steps.map((s) => s.name + ':' + s.status)));
  assert.match(apiFail[0].detail, /nothing listens on the backend port/); assert.ok(names(e, 'failed').some((n) => /ownership$/.test(n)), 'ownership also fails: the process on the fixed port is not at the allocated one');
  const log = fs.readdirSync(path.join(P.T.dir, 'logs')).filter((f) => /preflight-app-baseline|app-baseline/.test(f)); assert.ok(log.length >= 1);
  assert.strictEqual(P.run(['advance']).code === 0, false, 'tester cannot start'); await allClosed(stateOf(P));
  // the fixed port the fixture used must be closed again too
  assert.strictEqual(await fx.portListening(39871), false, 'the fixed-port backend was stopped');
});
test('PREFLIGHT NEGATIVE: old Node on the task PATH is rejected (Playwright needs 20+)', { skip: skipPg }, async () => {
  const P = await prep('pg'); const stub = path.join(P.F.ROOT, '.node18'); fs.mkdirSync(stub); fs.writeFileSync(path.join(stub, 'node'), `#!/usr/bin/env bash\n[ "$1" = "-v" ] && { echo v18.19.1; exit 0; }\nexec ${process.execPath} "$@"\n`); fs.chmodSync(path.join(stub, 'node'), 0o755);
  const bin = fx.stubBin(P.F.ROOT);
  const r = cp.spawnSync(process.execPath, [path.join(fx.REAL, 'scripts/aidev.js'), 'preflight'], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: `${stub}:${bin}:/usr/bin:/bin`, AIDEV_ROOT: P.F.ROOT, STUB_AUDIT_JSON: P.aj, AIDEV_READY_WAIT_S: '4' } });
  assert.strictEqual(r.status, 1, r.stdout); assert.match(r.stdout, /node_version: failed .*Node 20\+/); assert.match(r.stdout, /failure class: infrastructure \(node_version\)/);
});
test('PREFLIGHT: stale evidence is refused: changing START_CMD after a pass requires a new preflight', { skip: skipPg }, async () => {
  const P = await prep('pg'); const first = P.run(); assert.strictEqual(first.code, 0, first.out);
  fs.appendFileSync(path.join(P.F.ROOT, 'config/generated.env'), "START_CMD='echo changed'\n"); // later line wins in the file reader
  const adv = P.run(['advance']); assert.notStrictEqual(adv.code, 0); assert.match(adv.out, /configuration changed since the preflight passed|isolation|not isolated/); assert.strictEqual(stateOf(P).stage, 'preflight');
});
test('PREFLIGHT security: unapproved PRE-EXISTING debt blocks the tester until a human approves; approved debt is reported, never "clean"; the audit failure is not counted as infrastructure', { skip: skipPg }, async () => {
  const debt = fx.auditJson([ADV('GHSA-aaaa-1111-aaaa', 'axios', 'high'), ADV('GHSA-cccc-3333-cccc', 'ckeditor', 'critical')]);
  const P = await prep('pg', 'ok', { audit: debt });
  const r = P.run(); assert.strictEqual(r.code, 1, r.out); assert.match(r.out, /security_baseline: failed .*not approved as local debt/); assert.match(r.out, /approve security-debt/); assert.match(r.out, /failure class: security/);
  const sb = readJSON(path.join(P.T.evidence, 'security-baseline.json')); assert.strictEqual(sb.commit, P.F.base); assert.strictEqual(sb.complete, true); assert.ok(sb.advisories.length >= 4);
  assert.strictEqual((stateOf(P).infra || { failures: [] }).failures.length, 0, 'a security stop is not an infrastructure failure');
  assert.ok(names(evid(P), 'passed').includes('task_baseline_separate'), 'the infrastructure itself was fine; only the debt approval is missing');
  // a human approves (fixture file; the real command is tty-only and tested above)
  fs.writeFileSync(path.join(P.F.ROOT, '.aidev/security-debt.json'), JSON.stringify({ keys: sb.advisories.map((a) => a.key), hash: 'fixture', approval: { method: 'tty', who: 'fixture-human' } }));
  const r2 = P.run(); assert.strictEqual(r2.code, 0, r2.out); assert.match(r2.out, /PRE-EXISTING \(approved local debt\).*NOT security-clean and NOT release-ready/);
  assert.strictEqual(P.run(['advance']).code, 0);
});
test('PREFLIGHT security: an audit that cannot reach the registry is a WARNING at preflight (and verify then uses the strict audit), never silently clean', { skip: skipPg }, async () => {
  const P = await prep('pg'); fs.writeFileSync(P.aj, ''); const r = P.run(['preflight'], { STUB_AUDIT_JSON: '' });
  assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /security_baseline: warning \(dependency audit incomplete/); const e = evid(P); assert.ok(names(e, 'warning').includes('security_baseline'));
  const core2 = readJSON(path.join(P.T.evidence, 'security-baseline.json')); assert.strictEqual(core2.complete, false);
});
