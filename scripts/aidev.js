#!/usr/bin/env node
// aidev: persistent task state + deterministic verification for the hybrid workflow. Node, no dependencies.
// AI decides and develops. This tool verifies and enforces. Humans approve.
//
// It does NOT replace the shell automation: every test / security / integrity / app step is a call to the existing scripts/*.sh,
// run with the task's own worktree + runtime folders (AIDEV_CODE_DIR / AIDEV_RUN_DIR / AIDEV_LOG_DIR).
//
// Enforcement honesty: same-user files. State, approvals and evidence are plain files the same OS user can edit. They detect
// mistakes and sloppy shortcuts; they are NOT tamper-proof. See docs/HYBRID.md.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const cp = require('child_process');
const { classify, OWNER } = require('./aidev-classify.js');

const ROOT = path.resolve(process.env.AIDEV_ROOT || path.join(__dirname, '..'));
const AIDEV = path.join(ROOT, '.aidev');
const PROJECT = path.join(ROOT, 'workspace', 'code'); // the loaded project (its own git repo)

// ---------------------------------------------------------------- stages
const FULL = ['created', 'research', 'spec', 'awaiting_spec_approval', 'plan', 'awaiting_plan_approval', 'preflight', 'tests', 'baseline', 'implement', 'verify', 'review', 'awaiting_final_approval', 'completed'];
const LIGHT = FULL.filter((s) => !['research', 'plan', 'awaiting_plan_approval'].includes(s)); // same mandatory checks, fewer documents
const WORKING = new Set(['preflight', 'tests', 'baseline', 'implement', 'verify', 'review']);   // stages where the main thread must not just stop silently
const WAITING = new Set(['awaiting_spec_approval', 'awaiting_plan_approval', 'awaiting_final_approval']);
const TERMINAL = new Set(['completed', 'aborted']);
const stagesOf = (st) => (st.mode === 'light' ? LIGHT : FULL);

// control files that agents must not modify (detective check at the gate; preventive check in the hook)
const CONTROL_DIRS = ['scripts', 'deploy', 'templates', 'plugin', '.claude', '.vscode', 'test'];
const CONTROL_FILES = ['CLAUDE.md', 'docs/project-rules.md', 'config/project.env'];
const PROTECTED_IN_CODE = [/^tests\/playwright\.config\.[jt]s$/, /^tests\/helpers\/fixtures\.[jt]s$/, /^tests\/helpers\/(app|accounts|db|data|api|selftest)\.[jt]s$/, /^tests\/package(-lock)?\.json$/, /^\.github\//];

// ---------------------------------------------------------------- small helpers
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const now = () => new Date().toISOString();
const readJSON = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
function writeAtomic(f, data) { fs.mkdirSync(path.dirname(f), { recursive: true }); const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, data); fs.renameSync(t, f); }
const writeJSON = (f, o) => writeAtomic(f, JSON.stringify(o, null, 2) + '\n');
class Fail extends Error {}
const fail = (m) => { throw new Fail(m); };
function git(dir, args, opt = {}) {
  const r = cp.spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opt });
  if (r.status !== 0 && !opt.allowFail) fail(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return opt.raw ? r : (r.stdout || '').trim();
}

// ---------------------------------------------------------------- task files
const taskDir = (id) => path.join(AIDEV, 'tasks', id);
const statePath = (id) => path.join(taskDir(id), 'state.json');
const activeId = () => { try { return fs.readFileSync(path.join(AIDEV, 'active'), 'utf8').trim() || null; } catch (e) { return null; } };
function loadState(id) { const s = readJSON(statePath(id)); if (!s) fail(`no such task: ${id}`); return s; }
function activeState() { const id = activeId(); return id ? readJSON(statePath(id)) : null; }
function saveState(st, event) {
  st.updatedAt = now();
  if (event) { st.log = st.log || []; st.log.push({ at: st.updatedAt, ...event }); }
  writeJSON(statePath(st.id), st);
}
const dirs = (st) => ({
  task: taskDir(st.id), code: path.join(taskDir(st.id), 'code'), base: path.join(taskDir(st.id), 'baseline'),
  evidence: path.join(taskDir(st.id), 'evidence'), logs: path.join(taskDir(st.id), 'logs'),
  run: path.join(taskDir(st.id), 'run'), runBase: path.join(taskDir(st.id), 'run-baseline'),
});
const art = (st, name) => path.join(taskDir(st.id), name + '.md');
const readArt = (st, n) => { try { return fs.readFileSync(art(st, n), 'utf8'); } catch (e) { return null; } };
const artHash = (st, n) => { const c = readArt(st, n); return c == null ? null : sha(c); };

function freePort(from) {
  return new Promise((resolve) => {
    const tryp = (p) => { const s = net.createServer(); s.once('error', () => tryp(p + 1)); s.listen(p, '127.0.0.1', () => s.close(() => resolve(p))); };
    tryp(from);
  });
}

// Below Linux's ephemeral range (32768+): the OS hands those numbers to outgoing connections, which can steal a port we just reserved.
const PORT_BASE = 24100;
// Several distinct free ports in one go (frontend, backend and database of the task AND of its baseline never overlap).
async function allocPorts(from, n, exclude = new Set()) {
  const out = []; let p = from;
  while (out.length < n) { p = await freePort(p); if (!exclude.has(p)) { out.push(p); exclude.add(p); } p += 1; }
  return out;
}
const portsOf = (st) => ['task', 'baseline'].flatMap((w) => ['app', 'backend', 'db'].map((k) => (st.ports && st.ports[w] ? st.ports[w][k] : 0)));

function parseEnvFile(f) { // KEY=VALUE, same "never executed" idea as scripts/lib.sh
  const out = {};
  try { for (const l of fs.readFileSync(f, 'utf8').split('\n')) { const m = l.match(/^\s*([A-Z0-9_]+)=(.*)$/); if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, ''); } } catch (e) { /* none */ }
  return out;
}
function projectKey() {
  const a = parseEnvFile(path.join(ROOT, 'config/active.env')); const u = (a.REPO_URL || '').replace(/\/$/, '').replace(/\.git$/, '');
  return u.split(/[\/:]/).slice(-2).join('-').replace(/[^A-Za-z0-9._-]/g, '_');
}
function effectiveConfig() { // same precedence as scripts/lib.sh (generated < project.env < projects/<key>.env)
  return { ...parseEnvFile(path.join(ROOT, 'config/generated.env')), ...parseEnvFile(path.join(ROOT, 'config/project.env')), ...parseEnvFile(path.join(ROOT, 'config/projects', projectKey() + '.env')) };
}
// Commands that came from the project must be task-isolated: own database port/dir and own app port per task.
function isolationProblems(cfg = effectiveConfig()) {
  const out = []; const start = cfg.START_CMD || '';
  if (!start) out.push('START_CMD is not set');
  const DB = /\b(mongod|redis-server|valkey-server|postgres|pg_ctl|mysqld|mariadbd|memcached|cockroach|couchdb|etcd|rabbitmq-server)\b/;
  if (DB.test(start)) {
    if (!/AIDEV_DB_PORT/.test(start)) out.push('START_CMD starts a database but does not use ${AIDEV_DB_PORT:-<default>} for its port (a fixed port is shared between tasks and with other programs)');
    if (!/AIDEV_DB_DIR/.test(start)) out.push('START_CMD starts a database but does not use ${AIDEV_DB_DIR:-<default>} for its data folder (data must live in the task\'s own folder)');
  }
  if (/\b(docker|docker-compose|podman|kubectl)\b/.test(start)) out.push('START_CMD uses a container runtime: tasks must not touch Docker; start a plain local process instead');
  if (/\bPORT=\d+/.test(start) && !/\$\{?PORT/.test(start)) out.push('START_CMD hard-codes the app PORT; it must use ${PORT:-<default>}');
  for (const m of start.matchAll(/(?:^|[\s;&(|'"])((?:[A-Z][A-Z0-9_]*_)?PORT)=(\d{2,5})\b/g)) {
    if (m[1] === 'PORT' && !/\$\{?PORT/.test(start)) continue; // already reported above
    out.push(`START_CMD hard-codes ${m[1]}=${m[2]}: a fixed port is shared between the task, its baseline and other programs. Use ${m[1]}=\${AIDEV_BACKEND_PORT:-${m[2]}} for the backend, \${PORT:-${m[2]}} for the frontend, \${AIDEV_DB_PORT:-${m[2]}} for the database`);
  }
  // any other literal port in the command (--port 27555, -p 5433, host:1234) that is not an env reference
  const lit = [...start.matchAll(/(--port[= ]|-p\s+|--listen[= ]|--bind[= ][^\s:]*:|(?:127\.0\.0\.1|localhost|0\.0\.0\.0):)(\d{4,5})\b/g)].map((m) => m[2]);
  if (lit.length) out.push(`START_CMD contains literal port(s) ${[...new Set(lit)].join(', ')}: use ${'${AIDEV_DB_PORT:-...}'} for the database and ${'${PORT:-...}'} for the app`);
  if (/(^|[\s='"])\/(tmp|var|home|etc|opt|srv)\//.test(start) && !/AIDEV_DB_DIR|\$\{?TMPDIR/.test(start.replace(/\$\{[^}]*\}/g, (m) => (/AIDEV_/.test(m) ? 'AIDEV_DB_DIR' : m)))) out.push('START_CMD writes to a fixed absolute path (use ${AIDEV_DB_DIR:-...}, or a path inside the project)');
  for (const k of ['TEST_DATA_CLEAN_CMD', 'DB_DUMP_CMD']) if (/(127\.0\.0\.1|localhost|0\.0\.0\.0):\d{4,5}/.test((cfg[k] || '').replace(/\$\{AIDEV_DB_PORT[^}]*\}/g, '')) ) out.push(`${k} points at a literal database port (use \${AIDEV_DB_PORT:-...})`);
  return out;
}
const testsSubdir = () => parseEnvFile(path.join(ROOT, 'config/generated.env')).TESTS_SUBDIR || 'tests';

// ---------------------------------------------------------------- environment of a task (isolation)
// A task must never reach a real database: connection settings that exist in the user's shell are removed from the task environment.
const DB_ENV_SCRUB = /^(DATABASE_URL|DIRECT_URL|SHADOW_DATABASE_URL|TEST_DATABASE_URL|POSTGRES(QL)?_.*|PG[A-Z_]*|MONGO(DB)?_.*|REDIS_.*|MYSQL_.*|MARIADB_.*|DB_(HOST|PORT|USER|PASS|PASSWORD|NAME|URI|URL))$/;
const usesBackend = () => /AIDEV_BACKEND_PORT/.test(effectiveConfig().START_CMD || '');
function taskEnv(st, which = 'task') {
  const d = dirs(st); const base = which === 'baseline';
  const p = base ? st.ports.baseline : st.ports.task;
  const run = base ? d.runBase : d.run;
  const dbDir = path.join(run, 'db');
  const clean = {}; for (const [k, v] of Object.entries(process.env)) if (!DB_ENV_SCRUB.test(k)) clean[k] = v;
  const env = {
    ...clean,
    AIDEV_RUNTIME: which, AIDEV_FRONTEND_PORT: String(p.app), AIDEV_BACKEND_PORT: String(p.backend || ''),
    AIDEV_TASK_ID: st.id, AIDEV_BASE_SHA: st.baseSha || '',
    AIDEV_CODE_DIR: base ? d.base : d.code, AIDEV_RUN_DIR: run, AIDEV_LOG_DIR: base ? path.join(d.logs, 'app-baseline') : path.join(d.logs, 'app'),
    AIDEV_NO_DOTENV: '1',            // real secrets in .env are never loaded for a task
    PORT: String(p.app), AIDEV_DB_PORT: String(p.db), AIDEV_DB_DIR: dbDir,
    // synthetic, non-production values only
    DB_URI: `mongodb://127.0.0.1:${p.db}/aidev_${st.id.replace(/[^a-z0-9]/gi, '_')}`, MONGO_URL: `mongodb://127.0.0.1:${p.db}/aidev`,
    TEST_USER_EMAIL: 'aidev-user@example.test', TEST_USER_PASSWORD: 'synthetic-Password-1', TEST_API_TOKEN: 'synthetic-token',
    NODE_ENV: 'test', AIDEV_WORKERS: process.env.AIDEV_WORKERS || '1', // one Playwright worker: tests share the task's one database, so parallel workers would race
  };
  env.BASE_URL = `http://127.0.0.1:${p.app}`; // explicit: the generated.env value (a fixed port) must not win for a task
  if (p.backend && usesBackend()) env.API_URL = `http://127.0.0.1:${p.backend}`; // tests reach the API on its own port
  return env;
}
// Every step has a wall-clock limit (AIDEV_STEP_TIMEOUT_S, default 30 min). `timeout` kills the whole process group, so a hung
// test run or app start ends with exit 124 and a "step timeout" line (classified as infrastructure) instead of hanging the session.
function runScript(st, which, argv, logName, extra = {}, opt = {}) {
  const d = dirs(st); fs.mkdirSync(d.logs, { recursive: true });
  const log = path.join(d.logs, logName);
  const t0 = Date.now(); const limit = opt.timeoutS || Number(process.env.AIDEV_STEP_TIMEOUT_S) || 1800;
  const spawnOpt = { cwd: ROOT, env: { ...taskEnv(st, which), ...extra }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 };
  let r = cp.spawnSync('timeout', ['-k', '15', String(limit), ...argv], spawnOpt);
  if (r.error && r.error.code === 'ENOENT') r = cp.spawnSync(argv[0], argv.slice(1), spawnOpt); // no coreutils timeout on this machine
  let out = (r.stdout || '') + (r.stderr || '');
  if (r.status === 124) out += `\nstep timeout: ${argv.join(' ')} timed out after ${limit}s\n`;
  fs.writeFileSync(log, out);
  return { cmd: argv.join(' '), exit: r.status == null ? -1 : r.status, log: path.relative(taskDir(st.id), log), ms: Date.now() - t0, out };
}

// ---------------------------------------------------------------- fingerprints
const NOISE = /(^|\/)(node_modules|playwright-report|test-results)(\/|$)/;
function treeFingerprint(codeDir) { // everything that differs from the baseline commit, tracked or not
  const diff = git(codeDir, ['diff', 'HEAD', '--binary'], { raw: true }).stdout || '';
  const untracked = git(codeDir, ['ls-files', '--others', '--exclude-standard']).split('\n').filter((f) => f && !NOISE.test(f)).sort();
  const parts = untracked.map((f) => `${f}\0${sha(fs.readFileSync(path.join(codeDir, f)))}`);
  return sha(diff + '\n' + parts.join('\n'));
}
function changedFiles(codeDir) { // [{path, status}] vs HEAD, noise removed
  const out = git(codeDir, ['status', '--porcelain', '-uall']);
  return out.split('\n').filter(Boolean).map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3).replace(/^"|"$/g, '') })).filter((c) => !NOISE.test(c.path));
}
function controlsManifest() { // hash of the control surface (scripts, plugin, hooks, settings, templates)
  const files = [];
  const walk = (rel) => {
    const abs = path.join(ROOT, rel); let ents = [];
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const r = path.join(rel, e.name);
      if (e.name === 'node_modules' || e.name === '.git') continue;
      if (e.isDirectory()) walk(r); else if (e.isFile()) files.push(r);
    }
  };
  CONTROL_DIRS.forEach(walk); CONTROL_FILES.forEach((f) => { if (fs.existsSync(path.join(ROOT, f))) files.push(f); });
  const m = {}; for (const f of files.sort()) m[f] = sha(fs.readFileSync(path.join(ROOT, f)));
  return { hash: sha(JSON.stringify(m)), files: m };
}

// ---------------------------------------------------------------- failure classification (baseline verification)
const ENV_ERR = /ECONNREFUSED|ENOTFOUND|EADDRINUSE|ECONNRESET|Cannot find module|MODULE_NOT_FOUND|SyntaxError|browserType\.launch|Executable doesn't exist|net::ERR_|ERR_CONNECTION|socket hang up|Test timeout of|ReferenceError|is not defined|is not a function|fetch failed|Target page, context or browser has been closed|Cannot read properties of undefined|Failed to launch/i;
const ASSERT_ERR = /expect\(|Expected|Received|toBe|toEqual|toHave|toContain|toMatch|AssertionError/;
const INFRA_ERR = /ECONNREFUSED|ENOTFOUND|EADDRINUSE|ECONNRESET|Cannot find module|MODULE_NOT_FOUND|SyntaxError|browserType\.launch|Executable doesn't exist|net::ERR_|ERR_CONNECTION|socket hang up|fetch failed|Failed to launch|has been closed/i;
function classifyFailure(msg) {
  const m = String(msg || '');
  if (ENV_ERR.test(m)) return 'environment';
  if (ASSERT_ERR.test(m)) return 'assertion';
  return 'unknown';
}
const baseName = (f) => f.replace(/\\/g, '/');
function matchExpectation(exps, file) { return exps.find((e) => baseName(file) === e.file || baseName(file).endsWith('/' + e.file)); }

// Pure decision function (unit tested): did the new tests fail on the baseline for the expected behavioural reason?
function judgeBaseline(result, exps) {
  const reasons = []; const perFile = [];
  if (!result || !result.steps || !result.steps.length || !(result.tests || []).length) {
    return { verdict: 'inconclusive', reasons: ['the baseline run produced no test results (the baseline app may not have started, or tooling failed)'], perFile };
  }
  let rejected = false; let inconclusive = false;
  for (const e of exps) {
    const ts = result.tests.filter((t) => matchExpectation([e], t.file));
    const pf = { file: e.file, kind: e.kind, tests: ts.map((t) => ({ title: t.title, status: t.status, class: t.status === 'failed' ? classifyFailure(t.error) : null, error: (t.error || '').split('\n').slice(0, 4).join(' | ').slice(0, 300) })) };
    perFile.push(pf);
    if (!ts.length) { inconclusive = true; reasons.push(`${e.file}: did not run on the baseline`); continue; }
    if (ts.some((t) => t.status === 'skipped')) { rejected = true; reasons.push(`${e.file}: a test was skipped`); }
    if (e.kind === 'regression') {
      const bad = ts.filter((t) => t.status !== 'passed');
      if (bad.length) { rejected = true; reasons.push(`${e.file}: declared as a regression test but fails on the baseline`); }
      continue;
    }
    const failed = ts.filter((t) => t.status === 'failed');
    if (!failed.length) { rejected = true; reasons.push(`${e.file}: no test fails on the baseline, so it does not detect the missing behaviour`); continue; }
    for (const t of failed) {
      let c = classifyFailure(t.error);
      // A UI test that times out WAITING FOR the missing element is the expected behavioural failure, but only when the tester declared
      // a failureMatches regex that the message satisfies, and no infrastructure error is in the message.
      if (c === 'environment' && e.failureMatches && new RegExp(e.failureMatches, 'i').test(t.error || '') && /waiting for (getBy[A-Za-z]*\(|locator\()/.test(t.error || '') && !INFRA_ERR.test(t.error || '')) c = 'missing_element';
      if (c === 'assertion' && /Received:?\s*(\[[^\]]*\b)?5\d\d\b/.test(t.error || '') && !(e.failureMatches && new RegExp(e.failureMatches, 'i').test(t.error || ''))) c = 'server_error';
      if (c === 'server_error') { inconclusive = true; reasons.push(`${e.file} > ${t.title}: the server answered 5xx (could be a database/startup fault, not the missing behaviour); declare failureMatches if a 5xx is the expected failure`); }
      else if (c === 'environment') { inconclusive = true; reasons.push(`${e.file} > ${t.title}: failed for an environment/tooling reason, not behaviour: ${(t.error || '').split('\n')[0].slice(0, 160)}`); }
      else if (c === 'unknown') { inconclusive = true; reasons.push(`${e.file} > ${t.title}: failure is not a recognisable assertion`); }
      else if (e.failureMatches && !new RegExp(e.failureMatches, 'i').test(t.error || '')) { rejected = true; reasons.push(`${e.file} > ${t.title}: fails, but not for the declared reason /${e.failureMatches}/`); }
    }
  }
  const verdict = rejected ? 'rejected' : inconclusive ? 'inconclusive' : 'red_for_expected_reason';
  if (verdict === 'red_for_expected_reason') reasons.push('every behavioural test fails on the baseline with an assertion, every regression test passes');
  return { verdict, reasons, perFile };
}

// ---------------------------------------------------------------- approvals
function validApproval(st, kind) { // approval must be bound to the CURRENT artifact hash
  const a = (st.approvals || []).filter((x) => x.kind === kind && !x.revoked).pop();
  if (!a) return null;
  const cur = kind === 'final' ? (fs.existsSync(path.join(taskDir(st.id), 'report.json')) ? sha(fs.readFileSync(path.join(taskDir(st.id), 'report.json'))) : null) : artHash(st, kind);
  return cur && cur === a.hash ? a : null;
}
function recordApproval(st, kind, hash, opts) {
  let method; let who;
  if (opts.attest) { method = 'attested'; who = 'attested-from-chat'; }
  else {
    if (!process.stdin.isTTY || !process.stdout.isTTY) fail('Approval needs a human at a terminal (no TTY here). Run this command yourself in your own terminal, or pass --attest "<your exact words>" to record an attested approval.');
    const want = `APPROVE ${kind} ${hash.slice(0, 8)}`;
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(`Type exactly "${want}" to approve: `, (ans) => {
      rl.close();
      if (ans.trim() !== want) { console.error('Not approved.'); return resolve(false); }
      (st.approvals = st.approvals || []).push({ kind, hash, at: now(), method: 'tty', who: process.env.USER || 'user' });
      resolve(true);
    }));
  }
  (st.approvals = st.approvals || []).push({ kind, hash, at: now(), method, who, attestation: String(opts.attest).slice(0, 500) });
  return true;
}

// ---------------------------------------------------------------- gate (the completion rules)
const ST = ['passed', 'failed', 'skipped', 'not_executed', 'not_applicable', 'inconclusive'];
function evaluateGate(st) {
  const items = []; const add = (name, status, detail, mandatory = true) => items.push({ name, status, detail, mandatory });
  const d = dirs(st); const full = st.mode !== 'light';
  add('spec_approved', validApproval(st, 'spec') ? 'passed' : 'not_executed', 'human approval bound to the current spec hash');
  if (full) add('plan_approved', validApproval(st, 'plan') ? 'passed' : 'not_executed', 'human approval bound to the current plan hash');
  if (st.preflightRequired) { const pf = readJSON(path.join(d.evidence, 'preflight.json')); const pfOk = pf && pf.status === 'passed' && pf.fingerprint === preflightFingerprint(st); add('infrastructure_preflight', pfOk ? 'passed' : pf ? 'failed' : 'not_executed', pf ? (pfOk ? `database/API/frontend/isolation proven before the tests were written (${(pf.steps || []).filter((x) => x.status === 'passed').length} checks passed)` : `the preflight is ${pf.status === 'passed' ? 'stale (the runtime configuration changed since it passed)' : pf.status}`) : 'the infrastructure preflight never ran'); }
  if (st.helpersHash) { const cur = fs.existsSync(d.code) ? helpersHashOf(d.code) : null; const ok = cur === st.helpersHash; add('helpers_integrity', ok ? 'passed' : cur ? 'failed' : 'not_executed', ok ? 'the approved test helpers (login, API, users, seed, cleanup) are unchanged' : cur ? 'an approved test helper changed after it was approved: restore it, or re-approve onboarding in a NEW task' : 'no worktree yet'); }
  const wt = fs.existsSync(path.join(d.code, '.git')) && st.baseSha;
  const headOk = wt && git(d.code, ['rev-parse', 'HEAD']) === st.baseSha;
  add('worktree_isolated', wt ? (headOk ? 'passed' : 'failed') : 'not_executed', wt ? (headOk ? 'isolated worktree on the baseline commit, nothing committed' : 'HEAD moved: something was committed in the worktree') : 'no worktree');
  const base = readJSON(path.join(d.evidence, 'baseline.json'));
  const ts = readJSON(path.join(d.task, 'testset.json'));
  const curTs = wt && ts ? testsetHashNow(st, ts) : null;
  add('baseline_red_for_expected_reason', base ? (base.verdict === 'red_for_expected_reason' && base.testsetHash === (ts && ts.hash) ? 'passed' : base.verdict === 'inconclusive' ? 'inconclusive' : 'failed') : 'not_executed', base ? base.reasons.join('; ').slice(0, 300) : 'baseline verification has not run');
  add('tests_unchanged_since_baseline', ts && curTs ? (curTs === ts.hash ? 'passed' : 'failed') : 'not_executed', curTs && curTs !== ts.hash ? 'test files changed after the baseline: re-run baseline-verify' : 'frozen test files identical');
  const v = readJSON(path.join(d.evidence, 'verify.json'));
  const fpNow = wt ? treeFingerprint(d.code) : null;
  const vFresh = v && v.fingerprint === fpNow;
  for (const name of ['new_tests', 'regression', 'test_integrity', 'security', 'browser']) {
    const c = v && v.checks && v.checks[name];
    if (!c) add(name, 'not_executed', 'verify has not run');
    else if (!vFresh) add(name, 'inconclusive', 'code changed since this check ran: re-run verify');
    else add(name, c.status, c.detail || c.cmd || '', name !== 'browser' || c.status !== 'not_applicable');
  }
  const ctl = v && v.checks && v.checks.controls_intact; const liveCtl = controlsManifest().hash;
  const acc = (st.controlsAccepted || []).slice(-1)[0];
  const accOk = !acc || (st.approvals || []).some((x) => x.kind === 'controls' && x.hash === st.controls && !x.revoked);
  const ctlStatus = !ctl ? 'not_executed' : liveCtl !== st.controls ? 'failed' : !accOk ? 'failed' : ctl.status;
  add('controls_intact', ctlStatus, liveCtl !== st.controls ? 'control files differ from the approved manifest RIGHT NOW (checked live, not from the last verify)' : !accOk ? 'controls were changed without a matching human approval' : ctl ? ctl.detail : 'verify has not run');
  const hl = path.join(d.task, 'hook-log.jsonl'); // proof the project hook really saw (and could have denied) each role's tool calls
  const ev = fs.existsSync(hl) ? fs.readFileSync(hl, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter((e) => e && e.ev === 'PreToolUse') : [];
  const seen = (r) => ev.some((e) => e.agent && new RegExp(`(^|:)${r}$`).test(e.agent));
  const missingRoles = ['tester', 'developer'].filter((r) => !seen(r));
  add('enforcement_active', !fs.existsSync(hl) ? 'not_executed' : missingRoles.length ? 'failed' : 'passed', !fs.existsSync(hl) ? 'no hook log: the project hook never ran during this task' : missingRoles.length ? `hook never saw tool calls attributed to: ${missingRoles.join(', ')}` : `hook evaluated ${ev.length} tool calls (${ev.filter((e) => e.decision === 'deny').length} denied), incl. tester and developer`);
  const rv = readJSON(path.join(d.evidence, 'review.json'));
  add('independent_review', rv ? (rv.verdict === 'approve' && rv.fingerprint === fpNow ? 'passed' : rv.fingerprint !== fpNow ? 'inconclusive' : 'failed') : 'not_executed', rv ? `verdict=${rv.verdict}${rv.fingerprint !== fpNow ? ' (reviewed a different version of the code)' : ''}` : 'no review recorded');
  for (const it of items) {
    if (!ST.includes(it.status)) it.status = 'inconclusive';
    it.ok = it.status === 'passed' || (it.status === 'not_applicable' && it.name === 'browser' && !!st.noUi);
  }
  const blocking = items.filter((i) => i.mandatory && !i.ok);
  return { ok: blocking.length === 0, items, blocking: blocking.map((b) => b.name), fingerprint: fpNow };
}
function testsetHashNow(st, ts) {
  const d = dirs(st); const parts = [];
  for (const f of ts.files) { const p = path.join(d.code, testsSubdir(), f.path); parts.push(f.path + '\0' + (fs.existsSync(p) ? sha(fs.readFileSync(p)) : 'MISSING')); }
  return sha(parts.join('\n'));
}

// ---------------------------------------------------------------- commands
const C = {};
const X = {}; // extension points filled by scripts/aidev-infra.js (failure budget, preflight helpers)

C.init = async (a) => {
  if (!fs.existsSync(path.join(PROJECT, '.git'))) fail('No project loaded in workspace/code. Run scripts/start.sh <repo> first.');
  const cur = activeState();
  if (cur && !TERMINAL.has(cur.stage)) fail(`Task ${cur.id} is still active (stage ${cur.stage}). One task at a time: finish it (aidev complete) or abort it (aidev abort).`);
  const ob = readJSON(path.join(AIDEV, 'onboarding.json'));
  if (!ob || ob.hash !== onboardingHash()) fail(require('./aidev-classify.js').fourPart(ob ? 'The approved onboarding no longer matches the project.' : 'Onboarding has not been approved.', ob ? 'a project command, a config file or an approved test helper changed after you approved it (approvals are bound to the exact content).' : 'commands and test helpers derived from the project are untrusted until a human reviews them.', 'Review what changed, then approve it by typing the phrase in your terminal.', 'node scripts/aidev.js onboard-review   then   node scripts/aidev.js approve'));
  const iso = isolationProblems(); if (iso.length) fail(require('./aidev-classify.js').fourPart('The loaded project is not isolated enough for task runs:\n    - ' + iso.join('\n    - '), 'its start command would share a port, database folder or container runtime with other programs or tasks.', `Fix it in config/projects/${projectKey()}.env (it wins over generated.env), review it, and approve again.`, 'node scripts/aidev.js onboard-review'));
  const title = a._.join(' ').trim(); if (!title) fail('usage: aidev init "<requirement>" [--light] [--no-ui]');
  const id = `t-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-|-$/g, '')}`;
  const st = {
    schema: 1, id, title, mode: a.light ? 'light' : 'full', noUi: !!a['no-ui'], stage: 'created', createdAt: now(), approvals: [], log: [],
    ports: { task: { app: 0, backend: 0, db: 0 }, baseline: { app: 0, backend: 0, db: 0 } }, preflightRequired: true,
    helpersHash: helpersEngine() ? helpersHashOf() : null, controls: controlsManifest().hash, project: { head: git(PROJECT, ['rev-parse', 'HEAD']), branch: git(PROJECT, ['rev-parse', '--abbrev-ref', 'HEAD']) },
  };
  { const [a1, b1, c1, a2, b2, c2] = await allocPorts(PORT_BASE + Math.floor(Math.random() * 2000), 6); st.ports.task = { app: a1, backend: b1, db: c1 }; st.ports.baseline = { app: a2, backend: b2, db: c2 }; }
  saveState(st, { event: 'init', mode: st.mode });
  fs.writeFileSync(path.join(AIDEV, 'active'), id + '\n');
  fs.writeFileSync(art(st, 'requirement'), title + '\n');
  console.log(`task ${id} created (${st.mode}). Next: ${nextHint(st)}`);
};

// ---- project test helpers (P2): their CONTENT is part of what the human approves. A project that has not configured a database
// engine in helpers/data.js keeps the pre-P2 hash, so earlier approvals stay valid.
const HELPER_FILES = ['app.js', 'accounts.js', 'db.js', 'data.js', 'api.js', 'selftest.js'];
const helpersDir = (base) => path.join(base, testsSubdir(), 'helpers');
const helpersEngine = (base = PROJECT) => { try { const m = fs.readFileSync(path.join(helpersDir(base), 'data.js'), 'utf8').match(/\bengine['"]?:\s*['"](postgres|mongo)['"]/); return m ? m[1] : null; } catch (e) { return null; } };
const helpersHashOf = (base = PROJECT) => sha(HELPER_FILES.map((f) => { try { return `${f}\0${fs.readFileSync(path.join(helpersDir(base), f), 'utf8')}`; } catch (e) { return `${f}\0MISSING`; } }).join('\n--\n'));
function onboardingHash() {
  const f = ['config/generated.env', 'config/project.env'].map((p) => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch (e) { return ''; } });
  const active = parseEnvFile(path.join(ROOT, 'config/active.env'));
  const key = (active.REPO_URL || '').replace(/\.git$/, '').split(/[\/:]/).slice(-2).join('-').replace(/[^A-Za-z0-9._-]/g, '_');
  let pe = ''; try { pe = fs.readFileSync(path.join(ROOT, 'config/projects', key + '.env'), 'utf8'); } catch (e) { /* none */ }
  return sha(f.join('\n--\n') + '\n--\n' + pe + (helpersEngine() ? '\n--helpers--\n' + helpersHashOf() : ''));
}
C['onboard-review'] = () => {
  const g = parseEnvFile(path.join(ROOT, 'config/generated.env'));
  console.log('Commands that onboarding derived from the PROJECT (untrusted until you approve them):');
  const g2 = effectiveConfig(); Object.assign(g, g2);
  for (const k of ['INSTALL_CMD', 'BUILD_CMD', 'START_CMD', 'UNIT_TEST_CMD', 'TEST_DATA_CLEAN_CMD', 'DB_DUMP_CMD']) if (g[k]) console.log(`  ${k}=${g[k]}`);
  const iso = isolationProblems(); if (iso.length) console.log('\nNOT task-isolated yet:\n  - ' + iso.join('\n  - '));
  { const eng = helpersEngine(); if (eng) { const dd = helpersDir(PROJECT); console.log(`\nTest helpers (their CONTENT is part of this approval; protected from agents afterwards): engine=${eng}`); for (const f of HELPER_FILES) { let b = -1; try { b = fs.statSync(path.join(dd, f)).size; } catch (e) { /* missing */ } console.log(`  ${path.relative(ROOT, path.join(dd, f))}  ${b < 0 ? 'MISSING' : b + ' bytes'}`); } console.log(`  data definition: ${path.relative(ROOT, path.join(dd, 'data.js'))}  (read it: it states exactly which rows are seeded and what cleanup may delete)\n  They are validated against a task-owned database in preflight, never against another one.`); } else console.log('\nTest helpers: not configured (no PostgreSQL/MongoDB seed/cleanup helpers). See docs/ONBOARDING.md.'); }
  X.showDebt && X.showDebt();
  console.log(`hash: ${onboardingHash().slice(0, 8)}\nApprove in your terminal:  node scripts/aidev.js approve onboarding`);
};

const preflightFingerprint = (st) => { const c = effectiveConfig(); return sha(JSON.stringify([st.baseSha, st.ports, c.START_CMD, c.HEALTH_PATH, c.API_HEALTH_PATH, c.INSTALL_CMD, c.INSTALL_MODE, st.helpersHash || null])); };
function nextHint(st) {
  const s = st.stage; const L = st.mode === 'light';
  const h = {
    created: L ? 'analyse the requirement, then "advance" to the spec stage' : '"advance" to research',
    research: 'researcher agent -> save research (aidev save research), then advance',
    spec: 'planner drafts spec + acceptance scenarios -> aidev save spec, then advance',
    awaiting_spec_approval: 'WAIT for the human: node scripts/aidev.js approve spec',
    plan: 'planner drafts the plan -> aidev save plan, then advance',
    awaiting_plan_approval: 'WAIT for the human: node scripts/aidev.js approve plan',
    preflight: 'node scripts/aidev.js preflight: proves database, API, frontend, ports and task/baseline isolation BEFORE any tester starts (infrastructure is fixed here, never by writing tests), then advance',
    tests: 'tester writes failing tests in the worktree, then aidev freeze-tests --expect <file>, then advance',
    baseline: 'aidev baseline-verify (independent run on the original commit)',
    implement: 'developer implements the approved plan in the worktree, then advance',
    verify: 'aidev verify (new tests, regression, integrity, security, browser)',
    review: 'aidev review-pack -> reviewer agent -> aidev save review',
    awaiting_final_approval: 'WAIT for the human: node scripts/aidev.js approve final',
    completed: 'done',
  };
  return st.blocked ? `BLOCKED: ${st.blocked.reason}` : st.paused ? `PAUSED: ${st.paused.reason}` : h[s] || '';
}

C.status = (a) => {
  const st = a._[0] ? loadState(a._[0]) : activeState();
  if (!st) { console.log(a.json ? '{"active":false}' : 'no active task'); return; }
  const g = evaluateGate(st);
  if (a.json) { console.log(JSON.stringify({ active: true, id: st.id, stage: st.stage, mode: st.mode, next: nextHint(st), gate: g.ok, blocking: g.blocking, blocked: st.blocked || null, paused: st.paused || null }, null, 2)); return; }
  console.log(`task ${st.id}  [${st.mode}]  stage=${st.stage}\n  ${st.title}\n  next: ${nextHint(st)}`);
  if (st.running) console.log(`  running: ${st.running.step} (pid ${st.running.pid}, ${isAlive(st.running.pid) ? 'alive' : 'DEAD: interrupted, run: aidev resume'})`);
  if (st.infra && st.infra.failures && st.infra.failures.length) console.log(`  infrastructure failures so far: ${st.infra.failures.length} (last: ${st.infra.failures[st.infra.failures.length - 1].code})`);
  console.log(`  completion gate: ${g.ok ? 'PASS' : 'not yet. Missing: ' + g.blocking.join(', ')}`);
};

C.save = (a) => {
  const st = activeState() || fail('no active task'); const kind = a._[0];
  const allowed = { research: ['research'], spec: ['spec'], plan: ['plan'], review: ['review'], requirement: ['created', 'spec'] };
  if (!allowed[kind]) fail('usage: aidev save research|spec|plan|review [--file f]  (content from stdin otherwise)');
  if (!allowed[kind].includes(st.stage)) fail(`cannot save ${kind} while the task is in stage "${st.stage}" (expected ${allowed[kind].join('/')}). To change an approved document: aidev reopen ${kind}`);
  const content = a.file ? fs.readFileSync(a.file, 'utf8') : fs.readFileSync(0, 'utf8');
  if (!content.trim()) fail('empty content');
  if (kind === 'review') return saveReview(st, content);
  fs.writeFileSync(art(st, kind), content);
  saveState(st, { event: 'save', kind, hash: sha(content).slice(0, 12) });
  console.log(`${kind} saved (${sha(content).slice(0, 8)}). Next: advance`);
};

function saveReview(st, content) {
  let j; try { j = JSON.parse(content.replace(/^[\s\S]*?```json\s*|\s*```[\s\S]*$/g, '').trim() || content); } catch (e) { try { j = JSON.parse(content); } catch (e2) { fail('review must be JSON: {"verdict":"approve|changes_requested","fingerprint":"...","findings":[...]}'); } }
  if (!['approve', 'changes_requested'].includes(j.verdict)) fail('review.verdict must be approve or changes_requested');
  const fp = treeFingerprint(dirs(st).code);
  if (j.fingerprint !== fp) fail(`review.fingerprint (${j.fingerprint}) is not the current code fingerprint (${fp}); the reviewer must echo the one in the review pack`);
  if (j.verdict === 'approve' && (j.findings || []).some((f) => ['blocker', 'high'].includes(f.severity))) fail('cannot approve with blocker/high findings');
  fs.mkdirSync(dirs(st).evidence, { recursive: true });
  writeJSON(path.join(dirs(st).evidence, 'review.json'), { ...j, recordedAt: now() });
  saveState(st, { event: 'review', verdict: j.verdict });
  console.log(`review recorded: ${j.verdict} (${(j.findings || []).length} findings)`);
}

C.approve = async (a) => {
  const kind = a._[0];
  if (kind === 'onboarding') {
    const h = onboardingHash(); const rec = { kind, hash: h, approvals: [] };
    const tmp = { approvals: [] }; const ok = await recordApproval(tmp, 'onboarding', h, a);
    if (!ok) process.exit(1);
    writeJSON(path.join(AIDEV, 'onboarding.json'), { hash: h, approval: tmp.approvals[0] }); console.log('onboarding commands approved'); return;
  }
  if (kind === 'security-debt') return X.approveDebt(a);
  const st = activeState() || fail('no active task');
  if (!['spec', 'plan', 'final'].includes(kind)) fail('usage: aidev approve onboarding|spec|plan|final|security-debt');
  if (st.stage !== `awaiting_${kind}_approval`) fail(`stage is "${st.stage}", not awaiting_${kind}_approval`);
  if (kind === 'final') { const g = evaluateGate({ ...st, approvals: st.approvals }); const missing = g.blocking; if (missing.length) fail(`Mandatory checks are not satisfied: ${missing.join(', ')}. Final approval is for a verified result.`); writeReport(st); }
  const hash = kind === 'final' ? sha(fs.readFileSync(path.join(taskDir(st.id), 'report.json'))) : artHash(st, kind);
  if (!hash) fail(`no ${kind} document saved`);
  console.log(`--- ${kind} (${hash.slice(0, 8)}) ---\n${kind === 'final' ? fs.readFileSync(path.join(taskDir(st.id), 'report.md'), 'utf8') : readArt(st, kind)}\n---`);
  const ok = await recordApproval(st, kind, hash, a); if (!ok) process.exit(1);
  saveState(st, { event: 'approved', kind, method: st.approvals[st.approvals.length - 1].method });
  console.log(`${kind} approved (${st.approvals[st.approvals.length - 1].method}).`);
  if (kind !== 'final') await C.advance({ _: [] });
};

C.reject = (a) => { // human sends a document back
  const st = activeState() || fail('no active task'); const m = st.stage.match(/^awaiting_(spec|plan)_approval$/);
  if (!m) fail('nothing to reject at this stage');
  st.stage = m[1]; saveState(st, { event: 'rejected', kind: m[1], note: a._.join(' ') }); console.log(`sent back to ${m[1]}`);
};

C.reopen = (a) => { // change an approved document: invalidates everything downstream
  const st = activeState() || fail('no active task'); const kind = a._[0];
  const order = stagesOf(st);
  if (!['spec', 'plan', 'tests'].includes(kind) || !order.includes(kind)) fail('usage: aidev reopen spec|plan|tests');
  const idx = order.indexOf(kind);
  if (order.indexOf(st.stage) < idx) fail(`${kind} is not reached yet`);
  if (kind === 'tests') { fs.rmSync(path.join(taskDir(st.id), 'testset.json'), { force: true }); fs.rmSync(path.join(dirs(st).evidence, 'baseline.json'), { force: true }); }
  for (const f of ['verify.json', 'review.json']) fs.rmSync(path.join(dirs(st).evidence, f), { force: true });
  const downstream = { spec: ['spec', 'plan', 'final'], plan: ['plan', 'final'], tests: ['final'] }[kind];
  (st.approvals || []).forEach((x) => { if (downstream.includes(x.kind)) x.revoked = true; });
  st.stage = kind; st.paused = st.blocked = null; saveState(st, { event: 'reopen', kind }); console.log(`reopened ${kind}; downstream approvals and evidence invalidated`);
};

C.advance = async () => {
  const st = activeState() || fail('no active task'); const order = stagesOf(st); const d = dirs(st);
  if (st.blocked) fail(`task is blocked: ${st.blocked.reason}. aidev unblock first.`);
  const s = st.stage; const next = order[order.indexOf(s) + 1];
  if (!next || s === 'completed') fail('nothing to advance to');
  if (WAITING.has(s)) {
    const kind = s.split('_')[1];
    if (kind === 'final') fail('final approval is the human\'s; then run: aidev complete');
    if (!validApproval(st, kind)) fail(`waiting for the human to approve the ${kind}. They run: node scripts/aidev.js approve ${kind}`);
  }
  const G = {
    research: () => readArt(st, 'research') || fail('no research saved (aidev save research)'),
    spec: () => readArt(st, 'spec') || fail('no spec saved (aidev save spec)'),
    plan: () => readArt(st, 'plan') || fail('no plan saved (aidev save plan)'),
    preflight: () => { const pf = readJSON(path.join(d.evidence, 'preflight.json')); if (!pf || pf.status !== 'passed') fail(`the infrastructure preflight has not passed (${pf ? pf.status : 'not run'}): database, API, frontend and isolation must be proven BEFORE any tester starts. Run: node scripts/aidev.js preflight`); if (pf.fingerprint !== preflightFingerprint(st)) fail('the runtime configuration changed since the preflight passed (ports, commands or base commit): run preflight again'); },
    tests: () => { const ts = readJSON(path.join(d.task, 'testset.json')); if (!ts) fail('tests are not frozen: aidev freeze-tests --expect <file>'); if (testsetHashNow(st, ts) !== ts.hash) fail('test files changed after freezing: aidev freeze-tests again'); },
    baseline: () => { const b = readJSON(path.join(d.evidence, 'baseline.json')); const ts = readJSON(path.join(d.task, 'testset.json')); if (!b || b.verdict !== 'red_for_expected_reason' || b.testsetHash !== ts.hash) fail(`baseline not verified (${b ? b.verdict : 'not run'}). Run: aidev baseline-verify`); },
    implement: () => { const ch = changedFiles(d.code).filter((c) => !c.path.startsWith(testsSubdir() + '/')); if (!ch.length) fail('no application code changed in the worktree'); },
    verify: () => { const v = readJSON(path.join(d.evidence, 'verify.json')); if (!v) fail('run aidev verify first'); const g = evaluateGate(st); const b = g.items.filter((i) => i.mandatory && !i.ok && i.name !== 'independent_review'); if (b.length) fail(`verify has not passed: ${b.map((x) => x.name + '=' + x.status).join(', ')}`); },
    review: () => { const g = evaluateGate(st); const b = g.items.filter((i) => i.mandatory && !i.ok); if (b.length) fail(`cannot go to final approval: ${b.map((x) => x.name + '=' + x.status).join(', ')}`); },
  };
  if (G[s]) await G[s]();
  // leaving 'awaiting_*' needs nothing more here (approval checked above); entering tests creates the worktree
  if (next === 'preflight') await createWorktree(st); // the preflight needs the worktree to install and start the app
  if (next === 'awaiting_final_approval') writeReport(st);
  st.stage = next; st.paused = null; if (st.stageBlocks) st.stageBlocks[next] = 0;
  saveState(st, { event: 'advance', from: s, to: next }); console.log(`stage: ${s} -> ${next}\nnext: ${nextHint(st)}`);
};

async function createWorktree(st) {
  const d = dirs(st);
  if (!fs.existsSync(path.join(d.code, '.git'))) {
    fs.mkdirSync(path.dirname(d.code), { recursive: true });
    const dirty = git(PROJECT, ['status', '--porcelain']);
    st.baseSha = git(PROJECT, ['rev-parse', 'HEAD']);
    if (dirty) { // load-project seeds the test harness and pipeline UNCOMMITTED: baseline = a dangling snapshot commit of that state (no ref, branch or index of the project is touched)
      const idx = path.join(taskDir(st.id), 'snapshot.index'); const e = { ...process.env, GIT_INDEX_FILE: idx, GIT_AUTHOR_NAME: 'aidev', GIT_AUTHOR_EMAIL: 'aidev@localhost', GIT_COMMITTER_NAME: 'aidev', GIT_COMMITTER_EMAIL: 'aidev@localhost' };
      const g = (args) => { const r = cp.spawnSync('git', ['-C', PROJECT, ...args], { env: e, encoding: 'utf8' }); if (r.status !== 0) fail(`snapshot: git ${args[0]} failed: ${r.stderr}`); return r.stdout.trim(); };
      g(['read-tree', 'HEAD']); g(['add', '-A']); const tree = g(['write-tree']);
      st.baseSha = g(['commit-tree', tree, '-p', 'HEAD', '-m', 'aidev baseline snapshot of the loaded project']); st.snapshot = true; fs.rmSync(idx, { force: true });
    }
    st.branch = `aidev/${st.id}`;
    git(PROJECT, ['worktree', 'add', '-q', '-b', st.branch, d.code, st.baseSha]);
    if (dirty) st.note = 'workspace/code had uncommitted changes (e.g. the seeded test harness); the baseline is a snapshot commit that includes them';
  }
  const m = controlsManifest(); st.controls = m.hash; writeJSON(path.join(d.task, 'controls.json'), m);
  saveState(st, { event: 'worktree', baseSha: st.baseSha });
  console.log(`worktree: ${path.relative(ROOT, d.code)} (branch ${st.branch}, base ${st.baseSha.slice(0, 8)})`);
}

C['freeze-tests'] = (a) => {
  const st = activeState() || fail('no active task'); if (st.stage !== 'tests') fail('freeze-tests is for the tests stage');
  const d = dirs(st); const ts = testsSubdir();
  const exps = (a.expect === '-' ? (() => { try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { return null; } })() : readJSON(a.expect || fail('--expect <file.json> required: [{"file":"api/x.spec.js","kind":"behavior|regression","reason":"...","failureMatches":"optional regex"}] (or --expect - to read stdin)')));
  if (!Array.isArray(exps) || !exps.length) fail('expectations must be a non-empty array');
  const changes = changedFiles(d.code).filter((c) => c.path.startsWith(ts + '/'));
  if (changes.some((c) => c.status.includes('D'))) fail('test files were deleted; existing tests may only be added to');
  const prot = changedFiles(d.code).filter((c) => PROTECTED_IN_CODE.some((r) => r.test(c.path)));
  if (prot.length) fail(`protected verification controls were changed: ${prot.map((p) => p.path).join(', ')}`);
  const rel = changes.map((c) => c.path.slice(ts.length + 1));
  const specs = rel.filter((f) => /\.spec\.[jt]s$/.test(f));
  if (!specs.length) fail('no new or changed *.spec.* test file found in the worktree');
  for (const f of specs) { const e = exps.find((x) => x.file === f); if (!e) fail(`no expectation declared for ${f}`); if (!['behavior', 'regression'].includes(e.kind) || !e.reason) fail(`${f}: kind must be behavior|regression and a reason is required`); }
  for (const e of exps) if (!specs.includes(e.file)) fail(`expectation for ${e.file}, which is not a changed test file`);
  if (!exps.some((e) => e.kind === 'behavior')) fail('at least one behavior test is required (a test that fails before the feature exists)');
  const files = rel.map((f) => ({ path: f, sha256: sha(fs.readFileSync(path.join(d.code, ts, f))) }));
  const set = { frozenAt: now(), baseSha: st.baseSha, files, specFiles: specs, expectations: exps };
  set.hash = testsetHashNow(st, set);
  writeJSON(path.join(d.task, 'testset.json'), set);
  fs.rmSync(path.join(d.evidence, 'baseline.json'), { force: true });
  saveState(st, { event: 'freeze', files: files.length, hash: set.hash.slice(0, 12) });
  console.log(`frozen ${files.length} test file(s) (${specs.length} spec), hash ${set.hash.slice(0, 8)}. Next: advance, then baseline-verify`);
};

C['baseline-verify'] = (a) => {
  const st = activeState() || fail('no active task'); if (st.stage !== 'baseline') fail('baseline-verify is for the baseline stage (advance from tests first)');
  const d = dirs(st); const ts = readJSON(path.join(d.task, 'testset.json')) || fail('tests not frozen');
  if (testsetHashNow(st, ts) !== ts.hash) fail('test files differ from the frozen set; freeze again');
  if (st.blocked) fail(`task is blocked: ${st.blocked.reason}`);
  const guard = beginRun(st, 'baseline-verify');
  try {
    // 1. a SEPARATE checkout of the original commit, so nothing the developer did can leak in
    const prep = X.prepareBaseline(st); // reuses the original-commit checkout and its packages only while provably identical
    console.log(prep.reused ? `baseline environment reused (${prep.ms} ms): same commit, packages and configuration; tests folder and runtime state reset` : `baseline environment created (${prep.reasons[0]})`);
    const tsub = testsSubdir();
    for (const f of ts.files) { const dst = path.join(d.base, tsub, f.path); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(path.join(d.code, tsub, f.path), dst); if (sha(fs.readFileSync(dst)) !== f.sha256) fail(`copy of ${f.path} differs`); }
    // 2. run exactly those tests there (existing scripts, baseline runtime namespace)
    fs.mkdirSync(d.evidence, { recursive: true });
    const outJson = path.join(d.evidence, 'baseline-tests.json');
    const r = runScript(st, 'baseline', ['scripts/run-tests.sh', 'focus', 'aidev', '--files', ts.specFiles.join(','), '--json', outJson], 'baseline-run.log');
    runScript(st, 'baseline', ['scripts/app.sh', 'stop'], 'baseline-stop.log');
    const result = readJSON(outJson);
    const j = judgeBaseline(result, ts.expectations);
    // 3. the baseline tree must still be the baseline (no one edited it while we ran)
    const clean = git(d.base, ['status', '--porcelain', '--', ':!' + tsub]).split('\n').filter((l) => l && !NOISE.test(l)).length === 0;
    const ev = { verifiedAt: now(), baseEnv: { reused: prep.reused, reasons: prep.reasons, ms: prep.ms }, baseSha: st.baseSha, testsetHash: ts.hash, command: r.cmd, exit: r.exit, log: r.log, baselineTreeUntouched: clean, ...j };
    if (!clean) { ev.verdict = 'inconclusive'; ev.reasons.push('baseline checkout had unexpected changes'); }
    writeJSON(path.join(d.evidence, 'baseline.json'), ev);
    saveState(st, { event: 'baseline-verify', verdict: ev.verdict });
    console.log(`baseline: ${ev.verdict}`); ev.reasons.forEach((x) => console.log('  - ' + x));
    for (const pf of j.perFile) for (const t of pf.tests) console.log(`  ${pf.file} > ${t.title}: ${t.status}${t.class ? ' (' + t.class + ')' : ''}${t.error ? ' :: ' + t.error.slice(0, 140) : ''}`);
    X.stopDb(d.runBase);
    X.keepBaseline(st);
    if (ev.verdict === 'red_for_expected_reason') { X.roundOk(st, 'baseline'); console.log('Next: advance'); }
    else {
      process.exitCode = 1;
      const appLog = (() => { try { return fs.readFileSync(path.join(d.logs, 'app-baseline', 'app.log'), 'utf8').split('\n').slice(-40).join('\n'); } catch (e) { return ''; } })();
      const text = [ev.reasons.join('\n'), j.perFile.flatMap((pf) => pf.tests.map((t) => t.error || '')).join('\n'), r.out.split('\n').slice(-60).join('\n'), appLog].join('\n');
      // "rejected" = the tests ran fine but do not prove the missing behaviour: that is a TEST problem, never infrastructure
      const rejectedSig = ev.verdict === 'rejected' ? { class: 'test', code: 'baseline_rejected', hint: 'The tests ran, but they do not fail for the right reason on the original commit: the tester fixes them.', signature: 'test:baseline_rejected:' + sha(ev.reasons.map((x) => x.replace(/\d+/g, 'N')).join('|')).slice(0, 10) } : undefined;
      const res = X.roundFailed(st, 'baseline', text, { verdict: ev.verdict, precomputed: rejectedSig });
      ev.failureClass = res.classification; writeJSON(path.join(d.evidence, 'baseline.json'), ev);
      X.explain(st, res, ev.verdict);
    }
  } finally { endRun(st, guard); }
};
function cleanBaseline(st, keepRun) {
  const d = dirs(st);
  if (fs.existsSync(d.base)) { git(PROJECT, ['worktree', 'remove', '--force', d.base], { allowFail: true, raw: true }); fs.rmSync(d.base, { recursive: true, force: true }); git(PROJECT, ['worktree', 'prune'], { allowFail: true, raw: true }); }
  if (!keepRun) fs.rmSync(d.runBase, { recursive: true, force: true });
}

function beginRun(st, step) { st.running = { step, pid: process.pid, at: now() }; saveState(st); return step; }
function endRun(st) { const cur = activeState(); if (cur) { cur.running = null; saveState(cur); } }
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

C.verify = () => {
  const st = activeState() || fail('no active task'); if (!['implement', 'verify'].includes(st.stage)) fail('verify runs in the implement or verify stage');
  const d = dirs(st); const ts = readJSON(path.join(d.task, 'testset.json')) || fail('tests not frozen');
  if (st.stage === 'implement') { st.stage = 'verify'; saveState(st, { event: 'advance', from: 'implement', to: 'verify' }); }
  if (st.blocked) fail(`task is blocked: ${st.blocked.reason}`);
  const guard = beginRun(st, 'verify');
  const checks = {}; const set = (n, status, extra) => { checks[n] = { status, ...extra }; console.log(`  ${n}: ${status}${extra && extra.detail ? ' (' + extra.detail + ')' : ''}`); };
  try {
    fs.mkdirSync(d.evidence, { recursive: true });
    const fp0 = treeFingerprint(d.code);
    console.log('verify:');
    // tests identical to the ones used at the baseline
    if (testsetHashNow(st, ts) !== ts.hash) { set('new_tests', 'failed', { detail: 'test files changed since the baseline: reopen tests and re-run baseline-verify' }); }
    else {
      const nt = path.join(d.evidence, 'new-tests.json');
      const r = runScript(st, 'task', ['scripts/run-tests.sh', 'focus', 'aidev', '--files', ts.specFiles.join(','), '--json', nt], 'verify-new-tests.log');
      const j = readJSON(nt);
      set('new_tests', summarizeRun(r, j, { requireTests: true }), { cmd: r.cmd, exit: r.exit, log: r.log, detail: j ? `${j.summary.tests.passed} passed, ${j.summary.tests.failed} failed, ${j.summary.tests.skipped} skipped` : 'no result file' });
    }
    const rg = path.join(d.evidence, 'regression.json');
    const r2 = runScript(st, 'task', ['scripts/run-tests.sh', 'all', '--json', rg], 'verify-regression.log');
    const j2 = readJSON(rg);
    set('regression', summarizeRun(r2, j2, { requireTests: true }), { cmd: r2.cmd, exit: r2.exit, log: r2.log, detail: j2 ? `${j2.summary.tests.passed} passed, ${j2.summary.tests.failed} failed, ${j2.summary.tests.skipped} skipped` : 'no result file' });
    // browser verification = browser (chromium e2e) tests that actually executed and passed
    const e2e = j2 ? j2.tests.filter((t) => /^e2e\//.test(baseName(t.file))) : [];
    if (st.noUi) set('browser', 'not_applicable', { detail: 'declared at init: no UI change' });
    else if (!j2) set('browser', 'not_executed', { detail: 'no regression result' });
    else if (!e2e.length) set('browser', 'not_executed', { detail: 'no browser (e2e) test ran' });
    else set('browser', e2e.every((t) => t.status === 'passed') ? 'passed' : e2e.some((t) => t.status === 'failed') ? 'failed' : 'skipped', { detail: `${e2e.filter((t) => t.status === 'passed').length}/${e2e.length} browser tests passed`, tests: e2e.map((t) => `${t.file} > ${t.title}: ${t.status}`) });
    runScript(st, 'task', ['scripts/app.sh', 'stop'], 'verify-stop.log'); X.stopDb(d.run);
    const ti = runScript(st, 'task', ['scripts/test-integrity.sh'], 'verify-integrity.log');
    set('test_integrity', ti.exit === 0 ? 'passed' : 'failed', { cmd: ti.cmd, exit: ti.exit, log: ti.log });
    const sbf = X.securityBaselineFile(st); // a complete scan of the ORIGINAL commit: only NEW high/critical advisories fail this task
    const sc = runScript(st, 'task', ['scripts/security-check.sh'], 'verify-security.log', sbf ? { AIDEV_DEP_AUDIT_BASELINE: sbf } : {});
    const dm = /AUDIT_DEBT new=(\d+) preexisting=(\d+)/.exec(sc.out || ''); const debtN = dm ? +dm[2] : 0;
    const m = /AUDIT_SUMMARY ran=(\d+) skipped=(\d+)/.exec(sc.out || ''); const ranN = m ? +m[1] : 0, skipN = m ? +m[2] : 1;
    const waived = (st.approvals || []).some((x) => x.kind === 'waiver:security-audit' && !x.revoked);
    const incomplete = ranN === 0 || skipN > 0; // a skipped / absent dependency audit is NEVER a silent pass
    set('security', sc.exit !== 0 ? 'failed' : incomplete ? (waived ? 'passed' : 'skipped') : 'passed', { cmd: sc.cmd, exit: sc.exit, log: sc.log, detail: incomplete ? (waived ? `dependency audit incomplete (ran ${ranN}, skipped ${skipN}) but WAIVED by a human: ${(st.approvals.find((x) => x.kind === 'waiver:security-audit') || {}).reason}` : `dependency audit incomplete (ran ${ranN}, skipped ${skipN}): fix connectivity, or a human may run: aidev waive security-audit "<reason>"`) : debtN ? `no NEW advisories; ${debtN} pre-existing high/critical advisory(ies) from the original commit remain (approved security debt): this task is NOT security-clean and NOT release-ready` : `dependency audit ran for ${ranN} manifest(s)` });
    checks.security.debt = sbf ? { preExisting: debtN, baseline: path.basename(sbf) } : null;
    // controls + protected files
    const man = controlsManifest(); const prot = changedFiles(d.code).filter((c) => PROTECTED_IN_CODE.some((rx) => rx.test(c.path)));
    set('controls_intact', man.hash === st.controls && !prot.length ? 'passed' : 'failed', { detail: man.hash !== st.controls ? 'scripts/plugin/settings changed during the task' : prot.length ? 'protected test controls changed: ' + prot.map((p) => p.path).join(', ') : 'control files unchanged' });
    const fp1 = treeFingerprint(d.code);
    if (fp0 !== fp1) for (const k of Object.keys(checks)) if (checks[k].status === 'passed') { checks[k].status = 'inconclusive'; checks[k].detail = 'code changed while verify was running'; }
    writeJSON(path.join(d.evidence, 'verify.json'), { verifiedAt: now(), fingerprint: fp1, testsetHash: ts.hash, checks });
    saveState(st, { event: 'verify', checks: Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.status])) });
    const bad = Object.entries(checks).filter(([k, v]) => !(v.status === 'passed' || (k === 'browser' && v.status === 'not_applicable')));
    if (bad.length) {
      for (const [k, v] of bad) { try { const lg = v.log ? fs.readFileSync(path.join(taskDir(st.id), v.log), 'utf8').split('\n').slice(-80).join('\n') : ''; v.failureClass = classify(k === 'security' ? lg : `${v.detail || ''}\n${lg}`); } catch (e) { /* no log */ } }
      writeJSON(path.join(d.evidence, 'verify.json'), { verifiedAt: now(), fingerprint: fp1, testsetHash: ts.hash, checks });
      const worst = bad.map(([k, v]) => v.failureClass && { k, c: v.failureClass }).filter(Boolean);
      const pick = worst.find((x) => x.c.class === 'infrastructure') || worst.find((x) => x.c.class !== 'security') || worst[0];
      if (pick) { const res = X.roundFailed(st, 'verify', pick.c.signature + ':' + pick.k, { precomputed: pick.c, failed: bad.map(([k]) => k) }); X.explain(st, res, 'verify'); } else X.roundFailed(st, 'verify', bad.map(([k, v]) => k + v.status).join(','), { failed: bad.map(([k]) => k) });
    } else X.roundOk(st, 'verify');
    console.log(bad.length ? `VERIFY FAILED: ${bad.map(([k, v]) => k + '=' + v.status).join(', ')}` : 'VERIFY PASSED. Next: advance (then the independent review)');
    if (bad.length) process.exitCode = 1;
  } finally { endRun(st, guard); }
};
function summarizeRun(r, j, o) {
  if (!j) return 'inconclusive';
  if (o.requireTests && !j.tests.length) return 'not_executed';
  if (r.exit !== 0 || j.status === 'failed') return 'failed';
  return j.status === 'passed' ? 'passed' : j.status; // skipped / inconclusive / not_executed stay visible
}

C['review-pack'] = () => {
  const st = activeState() || fail('no active task'); if (st.stage === 'verify') { /* allow generating once verify passed */ }
  const d = dirs(st); const fp = treeFingerprint(d.code);
  const v = readJSON(path.join(d.evidence, 'verify.json')); const b = readJSON(path.join(d.evidence, 'baseline.json'));
  const diff = git(d.code, ['diff', 'HEAD']) + '\n' + git(d.code, ['ls-files', '--others', '--exclude-standard']).split('\n').filter((f) => f && !NOISE.test(f)).map((f) => `\n=== NEW FILE ${f} ===\n${fs.readFileSync(path.join(d.code, f), 'utf8')}`).join('');
  const pack = [`# Review pack for task ${st.id}`, `fingerprint: ${fp}`, '', '## Approved specification', readArt(st, 'spec') || '(none)', '', st.mode === 'full' ? '## Approved plan\n' + (readArt(st, 'plan') || '') : '', '## Test evidence (recorded by the verification tooling, not by the developer)',
    '```json', JSON.stringify({ baseline: b && { verdict: b.verdict, reasons: b.reasons, perFile: b.perFile }, verify: v && Object.fromEntries(Object.entries(v.checks).map(([k, c]) => [k, { status: c.status, detail: c.detail }])) }, null, 2), '```', '', '## Source + test changes', '```diff', diff, '```', ''].join('\n');
  fs.writeFileSync(path.join(d.task, 'review-pack.md'), pack);
  console.log(`review pack: ${path.relative(ROOT, path.join(d.task, 'review-pack.md'))}\nfingerprint: ${fp}`);
};

function writeReport(st) {
  const d = dirs(st); const g = evaluateGate(st); const b = readJSON(path.join(d.evidence, 'baseline.json')); const v = readJSON(path.join(d.evidence, 'verify.json')); const rv = readJSON(path.join(d.evidence, 'review.json'));
  const ts = readJSON(path.join(d.task, 'testset.json'));
  const stat = fs.existsSync(path.join(d.code, '.git')) ? git(d.code, ['diff', 'HEAD', '--stat']) : '';
  const j = { schema: 1, task: st.id, title: st.title, mode: st.mode, generatedAt: now(), baseSha: st.baseSha, branch: st.branch, fingerprint: g.fingerprint,
    approvals: (st.approvals || []).filter((a) => !a.revoked).map((a) => ({ kind: a.kind, hash: a.hash.slice(0, 12), method: a.method, at: a.at })),
    gate: { ok: g.ok, items: g.items.map(({ name, status, detail, mandatory }) => ({ name, status, mandatory, detail })) }, testset: ts && { hash: ts.hash, files: ts.files.map((f) => f.path) }, review: rv && { verdict: rv.verdict, findings: rv.findings || [] } };
  const sec = v && v.checks && v.checks.security; const debt = sec && sec.debt ? sec.debt.preExisting : 0;
  j.security = { clean: !debt && !!sec && sec.status === 'passed', preExisting: debt || 0, note: debt ? 'pre-existing high/critical dependency advisories remain (approved local security debt): NOT security-clean, NOT release-ready' : undefined };
  writeJSON(path.join(d.task, 'report.json'), j);
  const md = [`# Development report: ${st.title}`, '', `- task: \`${st.id}\` (${st.mode} workflow)`, `- baseline commit: \`${st.baseSha}\`  branch: \`${st.branch}\` (nothing committed, pushed or deployed)`, `- code fingerprint: \`${g.fingerprint}\``, `- **completion gate: ${g.ok ? 'ALL MANDATORY CHECKS PASSED' : 'NOT SATISFIED: ' + g.blocking.join(', ')}**`, '',
    ...(debt ? ['> **SECURITY DEBT: this task is NOT security-clean and NOT release-ready.** ' + debt + ' pre-existing high/critical dependency advisory(ies) from the original commit remain. No new ones were introduced. Local development was allowed because a human approved the debt; staging runs its own strict checks.', ''] : []),
    '## Human approvals', ...(st.controlsAccepted || []).map((c) => `- controls accepted (${c.method}) at ${c.at}: changed control files ${c.files.join(', ')}`), ...(j.approvals.length ? j.approvals.map((a) => `- ${a.kind}: ${a.method} at ${a.at} (hash ${a.hash})${a.method === 'attested' ? ' **attested from chat, not terminal-verified**' : ''}`) : ['- none recorded']), '',
    '## Gate', '| check | status | mandatory | detail |', '|---|---|---|---|', ...g.items.map((i) => `| ${i.name} | ${i.status} | ${i.mandatory ? 'yes' : 'no'} | ${String(i.detail || '').replace(/\|/g, '/').slice(0, 140)} |`), '',
    '## Baseline (tests written first, run independently on the original commit)', b ? `- verdict: **${b.verdict}**; command: \`${b.command}\` (exit ${b.exit}); log: ${b.log}` : '- not run', ...((b && b.perFile) || []).flatMap((p) => p.tests.map((t) => `  - ${p.file} > ${t.title}: ${t.status}${t.class ? ' (' + t.class + ')' : ''} ${t.error ? ':: ' + t.error.slice(0, 160) : ''}`)), '',
    '## Verification evidence', ...(v ? Object.entries(v.checks).map(([k, c]) => `- ${k}: ${c.status}${c.cmd ? ` \`${c.cmd}\` exit ${c.exit}` : ''}${c.detail ? ' ' + c.detail : ''}`) : ['- not run']), '',
    '## Independent review', rv ? `- verdict: ${rv.verdict}\n${(rv.findings || []).map((f) => `  - [${f.severity}] ${f.file || ''}: ${f.message || f.summary || ''}`).join('\n')}` : '- not run', '',
    '## Change summary', '```', stat, '```', '', '## Limits of this evidence', 'State, approvals and evidence are same-user files: they detect mistakes and shortcuts, they are not tamper-proof (see docs/HYBRID.md).', ''].join('\n');
  fs.writeFileSync(path.join(d.task, 'report.md'), md);
}
C.report = () => { const st = activeState() || fail('no active task'); writeReport(st); console.log(`report: ${path.relative(ROOT, path.join(dirs(st).task, 'report.md'))}`); };

C.gate = (a) => {
  const st = activeState() || fail('no active task'); const g = evaluateGate(st);
  if (a.json) console.log(JSON.stringify(g, null, 2)); else { for (const i of g.items) console.log(`  ${i.ok ? '✔' : '✖'} ${i.name}: ${i.status}${i.detail ? ' (' + String(i.detail).slice(0, 110) + ')' : ''}`); console.log(g.ok ? 'GATE: PASS' : `GATE: BLOCKED (${g.blocking.join(', ')})`); }
  if (!g.ok) process.exitCode = 1;
};

C.complete = () => {
  const st = activeState() || fail('no active task'); if (st.stage !== 'awaiting_final_approval') fail(`stage is "${st.stage}", not awaiting_final_approval`);
  const g = evaluateGate(st);
  if (!g.ok) { saveState(st, { event: 'complete-refused', blocking: g.blocking }); fail(`REFUSED: not marked complete. Mandatory checks not satisfied: ${g.blocking.join(', ')}`); }
  if (!validApproval(st, 'final')) fail('the human has not approved the final report (node scripts/aidev.js approve final)');
  // the work only exists uncommitted in the worktree: export it and PROVE it re-applies to a clean baseline before we say "completed"
  const rec = exportPatch(st); const probe = path.join(dirs(st).task, 'recovery-probe');
  try { const fp = applyPatchClean(st, probe, rec); if (fp !== rec.fingerprint) fail(`REFUSED: exported patch does not reproduce the verified code (fingerprint ${fp})`); }
  finally { git(PROJECT, ['worktree', 'remove', '--force', probe], { allowFail: true, raw: true }); fs.rmSync(probe, { recursive: true, force: true }); git(PROJECT, ['worktree', 'prune'], { allowFail: true, raw: true }); }
  st.patch = { file: 'final.patch', sha256: rec.patchSha256, files: rec.files.length, recoveryProven: true };
  st.stage = 'completed'; st.completedAt = now(); saveState(st, { event: 'completed' }); console.log(`task COMPLETED (nothing was committed, pushed or deployed).\nwork preserved: ${path.relative(ROOT, path.join(dirs(st).task, 'final.patch'))} (${rec.files.length} files; re-applies to a clean baseline: proven). Recover with: node scripts/aidev.js recover ${st.id} --into <dir>`);
};

// ---------------------------------------------------------------- safe preservation of the work
function exportPatch(st) { // nothing is ever committed, so the work lives only in the worktree: keep it as a patch + manifest
  const d = dirs(st); if (!fs.existsSync(path.join(d.code, '.git'))) fail('no worktree to export');
  const untracked = git(d.code, ['ls-files', '--others', '--exclude-standard']).split('\n').filter((f) => f && !NOISE.test(f));
  for (const f of untracked) git(d.code, ['add', '-N', '--', f], { allowFail: true, raw: true });
  const patch = git(d.code, ['diff', 'HEAD', '--binary'], { raw: true }).stdout || '';
  for (const f of untracked) git(d.code, ['reset', '-q', '--', f], { allowFail: true, raw: true }); // undo intent-to-add: the worktree is left exactly as it was
  const pf = path.join(d.task, 'final.patch'); writeAtomic(pf, patch);
  const ph = st.project && st.project.head; let snapshot = []; // what the loaded project had on top of its commit when the task started (test harness, workflow, install artefacts)
  if (ph && st.baseSha) snapshot = git(PROJECT, ['diff', '--name-only', '--diff-filter=AM', ph, st.baseSha], { allowFail: true }).split('\n').filter((f) => f && !NOISE.test(f)).map((f) => ({ path: f, blob: git(PROJECT, ['rev-parse', `${st.baseSha}:${f}`], { allowFail: true }) }));
  const rec = { exportedAt: now(), projectHead: ph || null, snapshot, baseSha: st.baseSha, branch: st.branch, patchSha256: sha(patch), bytes: patch.length, fingerprint: treeFingerprint(d.code), files: [...git(d.code, ['diff', 'HEAD', '--name-only']).split('\n').filter(Boolean), ...untracked].sort() };
  writeJSON(path.join(d.task, 'recover.json'), rec); return rec;
}
function applyPatchClean(st, into, rec) { // apply the patch to a CLEAN checkout of the baseline; returns the resulting fingerprint
  const d = dirs(st); const pf = path.join(d.task, 'final.patch');
  if (sha(fs.readFileSync(pf, 'utf8')) !== rec.patchSha256) fail('final.patch does not match its recorded hash');
  git(PROJECT, ['worktree', 'add', '-q', '--detach', into, rec.baseSha]);
  const r = cp.spawnSync('git', ['-C', into, 'apply', '--whitespace=nowarn', pf], { encoding: 'utf8' });
  if (r.status !== 0) fail('patch does not apply to a clean baseline: ' + (r.stderr || '').trim());
  return treeFingerprint(into);
}
C.recover = (a) => { // aidev recover <taskId> --into <dir> : rebuild the finished change on a clean baseline checkout
  const id = a._[0] || fail('usage: aidev recover <taskId> --into <dir>'); const st = loadState(id); const d = dirs(st);
  const rec = readJSON(path.join(d.task, 'recover.json')) || fail('no recover.json: this task never exported its work'); const into = path.resolve(a.into || path.join(d.task, 'recovered'));
  if (fs.existsSync(into)) fail(`${into} already exists`);
  const fp = applyPatchClean(st, into, rec);
  console.log(`recovered into ${into}\n  base ${rec.baseSha.slice(0, 8)}, ${rec.files.length} file(s)\n  fingerprint ${fp === rec.fingerprint ? 'IDENTICAL to the verified one' : 'DIFFERS from the verified one (' + fp + ')'}`);
  if (fp !== rec.fingerprint) process.exitCode = 1;
};
C.waive = async (a) => { // a HUMAN may waive ONE named, skippable check with a written reason; bound to the reason text
  const st = activeState() || fail('no active task'); const what = a._[0]; const reason = a._.slice(1).join(' ').trim();
  if (what !== 'security-audit') fail('only "security-audit" can be waived. usage: aidev waive security-audit "<reason>"'); if (reason.length < 10) fail('a written reason (10+ characters) is required');
  const ok = await recordApproval(st, 'waiver:' + what, sha(reason), a); if (!ok) process.exit(1);
  st.approvals[st.approvals.length - 1].reason = reason; saveState(st, { event: 'waiver', what, reason }); console.log(`waived ${what}: ${reason}`);
};
C.selftest = () => { // does the project hook actually run and deny? (a broken hook must not be trusted silently)
  const sample = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: ROOT };
  const r = cp.spawnSync('node', [path.join(ROOT, 'scripts/aidev-hook.js')], { input: JSON.stringify(sample), encoding: 'utf8', env: { ...process.env, AIDEV_SELFTEST: '1' } });
  let j = {}; try { j = JSON.parse(r.stdout); } catch (e) { /* no output */ }
  const ok = r.status === 0 && j.hookSpecificOutput && j.hookSpecificOutput.permissionDecision === 'deny';
  console.log(ok ? 'hook selftest: OK (git push is denied)' : `hook selftest: FAILED (exit ${r.status}, output ${String(r.stdout).slice(0, 120)}, ${String(r.stderr).slice(0, 120)})`); if (!ok) process.exitCode = 1;
};

C.block = (a) => { const st = activeState() || fail('no active task'); st.blocked = { reason: a._.join(' ') || 'unspecified', at: now(), from: st.stage }; saveState(st, { event: 'blocked', reason: st.blocked.reason }); console.log('recorded blocker; the session may stop and report it'); };
C.unblock = () => { const st = activeState() || fail('no active task'); if (st.blocked && st.blocked.auto) { if (!process.stdin.isTTY || !process.stdout.isTTY) fail('this task was stopped AUTOMATICALLY (repeated failures). A human must look at it and run: node scripts/aidev.js unblock, in a terminal'); st.infra = null; st.rounds = null; } st.blocked = null; saveState(st, { event: 'unblocked' }); console.log('unblocked'); };
C.pause = (a) => { const st = activeState() || fail('no active task'); st.paused = { reason: a._.join(' ') || 'waiting for the human', at: now() }; saveState(st, { event: 'paused', reason: st.paused.reason }); console.log('paused; the session may stop'); };
C.abort = () => { const st = activeState() || fail('no active task'); st.stage = 'aborted'; saveState(st, { event: 'aborted' }); C.cleanup({ _: [] }); console.log('task aborted'); };

C.exec = (a) => { // run any command in the task's environment: aidev exec -- scripts/app.sh start
  const st = activeState() || fail('no active task'); const argv = a._; if (!argv.length) fail('usage: aidev exec -- <command...>');
  if (!/^(scripts\/(app|run-tests|security-check|test-integrity|explore)\.sh|npx playwright|npm)\b/.test(argv.join(' '))) fail('exec only runs the project scripts (app, run-tests, security-check, test-integrity, explore), npm and npx playwright');
  const which = a.baseline ? 'baseline' : 'task'; const cwd = argv[0] === 'npm' || argv[0] === 'npx' ? dirs(st).code : ROOT;
  const r = cp.spawnSync(argv[0], argv.slice(1), { cwd, env: taskEnv(st, which), stdio: 'inherit' }); process.exitCode = r.status == null ? 1 : r.status;
};
C.env = () => { const st = activeState() || fail('no active task'); const e = taskEnv(st); for (const k of Object.keys(e).filter((k) => k.startsWith('AIDEV_') || ['PORT', 'DB_URI', 'MONGO_URL'].includes(k))) console.log(`${k}=${e[k]}`); };

C.resume = () => { // after an interruption: reconcile, clean orphans, tell what to do next
  const st = activeState() || fail('no active task'); const d = dirs(st); const notes = [];
  if (st.running && !isAlive(st.running.pid)) { notes.push(`interrupted during "${st.running.step}" (pid ${st.running.pid} is gone)`); for (const w of ['task', 'baseline']) { if (fs.existsSync(dirs(st)[w === 'task' ? 'run' : 'runBase'])) runScript(st, w, ['scripts/app.sh', 'stop'], `resume-stop-${w}.log`); } if (st.running.step === 'baseline-verify') cleanBaseline(st); st.running = null; }
  else if (st.running) notes.push(`"${st.running.step}" is still running in pid ${st.running.pid}`);
  if (st.baseSha && !fs.existsSync(path.join(d.code, '.git'))) notes.push('WORKTREE MISSING; the task cannot continue. aidev abort and start again');
  const ts = readJSON(path.join(d.task, 'testset.json'));
  if (ts && fs.existsSync(path.join(d.code, '.git')) && testsetHashNow(st, ts) !== ts.hash) notes.push('test files changed since they were frozen: reopen tests and re-run baseline-verify');
  const stale = ['verify', 'review', 'awaiting_final_approval'].includes(st.stage) && fs.existsSync(path.join(d.code, '.git')) && (() => { const v = readJSON(path.join(d.evidence, 'verify.json')); return v && v.fingerprint !== treeFingerprint(d.code); })();
  if (stale) notes.push('code changed since the last verify: evidence is stale, re-run verify');
  saveState(st, { event: 'resume', notes });
  console.log(`task ${st.id} at stage "${st.stage}"`); notes.forEach((n) => console.log(' - ' + n)); console.log('next: ' + nextHint(st));
};

C.cleanup = () => {
  const st = activeState(); if (!st) return; const d = dirs(st);
  for (const w of ['task', 'baseline']) { try { runScript(st, w, ['scripts/app.sh', 'stop'], `cleanup-stop-${w}.log`); } catch (e) { /* ignore */ } }
  cleanBaseline(st);
  if (TERMINAL.has(st.stage) && fs.existsSync(path.join(d.code, '.git')) && !fs.existsSync(path.join(d.task, 'recover.json'))) { const rec = exportPatch(st); console.log(`work saved as .aidev/tasks/${st.id}/final.patch (${rec.files.length} files)`); }
  if (TERMINAL.has(st.stage) && fs.existsSync(d.code)) { git(PROJECT, ['worktree', 'remove', '--force', d.code], { allowFail: true, raw: true }); git(PROJECT, ['worktree', 'prune'], { allowFail: true, raw: true }); }
  console.log('runtime stopped' + (TERMINAL.has(st.stage) ? ', worktree removed (branch ' + st.branch + ' kept)' : ''));
};

C['controls-accept'] = async (a) => { // the control surface (scripts/plugin/settings) changed during the task: a HUMAN must accept the exact change
  const st = activeState() || fail('no active task'); const d = dirs(st);
  const old = (readJSON(path.join(d.task, 'controls.json')) || { files: {} }).files; const cur = controlsManifest();
  const changed = [...new Set([...Object.keys(old), ...Object.keys(cur.files)])].filter((f) => old[f] !== cur.files[f]).sort();
  if (!changed.length) { console.log('control files are unchanged'); return; }
  console.log('Control files that changed since the task started:\n' + changed.map((f) => `  ${old[f] ? (cur.files[f] ? 'modified' : 'deleted ') : 'added   '} ${f}`).join('\n'));
  console.log('\nAfter accepting, verify must be run again (and the baseline if tests changed).');
  const ok = await recordApproval(st, 'controls', cur.hash, a); if (!ok) process.exit(1);
  st.controls = cur.hash; st.controlsAccepted = [...(st.controlsAccepted || []), { at: now(), files: changed, hash: cur.hash.slice(0, 12), method: st.approvals[st.approvals.length - 1].method }];
  writeJSON(path.join(d.task, 'controls.json'), cur); fs.rmSync(path.join(d.evidence, 'verify.json'), { force: true });
  saveState(st, { event: 'controls-accepted', files: changed }); console.log('accepted; run: aidev verify');
};

C.rework = (a) => { // review asked for changes (or a check failed): back to implement. Baseline evidence stays valid; verify/review evidence is archived.
  const st = activeState() || fail('no active task'); const d = dirs(st);
  if (!['verify', 'review', 'awaiting_final_approval'].includes(st.stage)) fail(`rework applies to verify/review/awaiting_final_approval (stage is ${st.stage})`);
  const arch = path.join(d.evidence, 'archive'); fs.mkdirSync(arch, { recursive: true }); const n = fs.readdirSync(arch).length + 1;
  for (const f of ['review.json', 'verify.json']) { const src = path.join(d.evidence, f); if (fs.existsSync(src)) fs.renameSync(src, path.join(arch, `${String(n).padStart(2, '0')}-${f}`)); }
  (st.approvals || []).forEach((x) => { if (x.kind === 'final') x.revoked = true; });
  st.stage = 'implement'; st.paused = st.blocked = null; saveState(st, { event: 'rework', reason: a._.join(' ') }); console.log('back to implement; previous review/verify evidence archived in evidence/archive');
};

C['isolation-check'] = (a) => { // used by scripts/onboard.sh to feed problems back to the model; also usable by hand
  const f = a._[0]; if (!f) fail('usage: aidev isolation-check <env-file>');
  const prob = isolationProblems({ ...parseEnvFile(f), ...parseEnvFile(path.join(ROOT, 'config/projects', projectKey() + '.env')) });
  if (prob.length) { console.log('NOT task-isolated:\n  - ' + prob.join('\n  - ')); process.exitCode = 1; } else console.log('isolation check passed');
};

C.controls = () => { const m = controlsManifest(); console.log(`${m.hash}  (${Object.keys(m.files).length} control files)`); };

// ---------------------------------------------------------------- CLI plumbing
function parseArgs(argv) {
  const a = { _: [] }; let i = 0;
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') { a._.push(...argv.slice(i + 1)); break; }
    if (t.startsWith('--')) { const k = t.slice(2); const nxt = argv[i + 1]; if (nxt !== undefined && !nxt.startsWith('--') && ['file', 'expect', 'attest', 'into'].includes(k)) { a[k] = nxt; i++; } else a[k] = true; }
    else a._.push(t);
  }
  return a;
}
// while a task is blocked nothing may move it forward; reading, resuming, recovering and the human's unblock stay available
const BLOCKED_REFUSES = new Set(['advance', 'save', 'freeze-tests', 'baseline-verify', 'verify', 'review-pack', 'preflight', 'quick', 'complete', 'security-baseline']);
const BLOCKED_REFUSES_AUTO = new Set(['rework', 'reopen']); // a manual block can still be sent back by the human; an automatic one only by unblock
async function main(argv) {
  const cmd = argv[0]; const fn = C[cmd];
  if (!fn) { console.error(`aidev commands: ${Object.keys(C).join(' ')}`); process.exit(2); }
  try { const bs = activeState(); if (bs && bs.blocked && (BLOCKED_REFUSES.has(cmd) || (bs.blocked.auto && BLOCKED_REFUSES_AUTO.has(cmd)))) fail(`task is blocked${bs.blocked.code ? ' (' + bs.blocked.code + ')' : ''}: ${bs.blocked.reason}. Report: node scripts/aidev.js blocker. A human clears it with: node scripts/aidev.js unblock (in a terminal)`); await fn(parseArgs(argv.slice(1))); } catch (e) { if (e instanceof Fail) { console.error('aidev: ' + e.message); process.exit(1); } throw e; }
}
module.exports = { HELPER_FILES, helpersDir, helpersEngine, helpersHashOf, PORT_BASE, onboardingHash, X, allocPorts, portsOf, taskEnv, runScript, cleanBaseline, beginRun, endRun, isAlive, freePort, parseEnvFile, projectKey, preflightFingerprint, usesBackend, classify, OWNER, git, fail, readJSON, writeJSON, writeAtomic, recordApproval, activeId, PROJECT, NOISE, now, exportPatch, applyPatchClean, INFRA_ERR, isolationProblems, effectiveConfig, ROOT, AIDEV, FULL, LIGHT, WORKING, WAITING, TERMINAL, stagesOf, activeState, loadState, saveState, evaluateGate, judgeBaseline, classifyFailure, treeFingerprint, controlsManifest, testsetHashNow, validApproval, taskDir, dirs, sha, nextHint, CONTROL_DIRS, CONTROL_FILES, PROTECTED_IN_CODE, testsSubdir, C, main };
require('./aidev-release.js')(module.exports);
require('./aidev-infra.js')(module.exports);
require('./aidev-p1.js')(module.exports);
require('./aidev-p2.js')(module.exports);
if (require.main === module) main(process.argv.slice(2));
