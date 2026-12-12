// Disposable stacks for the P0 tests. Everything is generated into a temp folder; nothing touches a real database or the network.
//
//   pg    : frontend (static server) + backend (health/items via the psql CLI) + a REAL PostgreSQL started by START_CMD
//   mern  : frontend + backend + a REAL mongod (health via mongosh). "MERN-shaped": the web tier uses node's http module,
//           not express/react, because the tests must run offline (npm packages would need the registry).
// Both have NESTED packages (backend/, frontend/) with a local `file:` dependency, so `npm ci` is exercised without a registry.
// START_CMD uses only the generic AIDEV_* variables (no project-specific platform code).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const REAL = process.env.AIDEV_PLATFORM_ROOT || path.join(__dirname, '..', '..'); // AIDEV_PLATFORM_ROOT: benchmark an older copy of the platform
const NODE22 = path.join(process.env.HOME || '', '.nvm/versions/node/v22.23.3/bin');
const w = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const g = (cwd, ...a) => cp.execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
const which = (x) => { const r = cp.spawnSync('bash', ['-c', `command -v ${x}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : null; };
const report = () => Object.fromEntries(cp.spawnSync('bash', [path.join(REAL, 'scripts/tools.sh'), 'report'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((l) => l.split('=')));
const have = { // same discovery the platform uses: a tool counts when the platform can find it, on PATH or not
  pg: () => { const r = report(); return r.initdb !== 'MISSING' && r.pg_ctl !== 'MISSING' && r.psql !== 'MISSING' && r.createdb !== 'MISSING'; },
  mongo: () => { const r = report(); return r.mongod !== 'MISSING' && r.mongosh !== 'MISSING'; },
};

const BACKEND = (kind) => `'use strict';
const http = require('http'); const cp = require('child_process');
require('tiny-dep'); // proves the nested package's dependency was installed
const port = Number(process.env.PORT);
const q = (args) => cp.spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 8000 });
const dbOk = () => ${kind === 'pg'
    ? "q(['psql', '-h', '127.0.0.1', '-p', process.env.DB_PORT, '-d', 'fixture', '-tAc', 'select 1']).stdout.trim() === '1'"
    : "q(['mongosh', '--quiet', '--port', process.env.DB_PORT, '--eval', 'db.runCommand({ping:1}).ok']).stdout.trim() === '1'"};
http.createServer((req, res) => {
  if (req.url === '/health') { const ok = dbOk(); res.writeHead(ok ? 200 : 500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok })); }
  res.writeHead(200); res.end('api');
}).listen(port, '127.0.0.1');
`;
// a backend that IGNORES the platform's port and binds a fixed one (what a project with a hard-coded port does)
const BACKEND_FIXED = `'use strict';
const http = require('http'); require('tiny-dep');
http.createServer((q, r) => { r.writeHead(200); r.end('api'); }).listen(Number(process.env.FIXED_BACKEND_PORT), '127.0.0.1');
`;
const FRONTEND = `'use strict';
const http = require('http'); require('tiny-dep');
http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><div id="app">fixture frontend, api on ' + process.env.API_PORT + '</div>'); }).listen(Number(process.env.PORT), '127.0.0.1');
`;

const DB_START = {
  pg: 'mkdir -p ${AIDEV_DB_DIR:-/tmp/p0-db} && (initdb -D ${AIDEV_DB_DIR:-/tmp/p0-db} --no-locale --encoding=UTF8 -A trust >/dev/null 2>&1 || true) && (pg_ctl -D ${AIDEV_DB_DIR:-/tmp/p0-db} -o "-p ${AIDEV_DB_PORT:-27555} -k /tmp" -l ${AIDEV_DB_DIR:-/tmp/p0-db}/pg.log start >/dev/null 2>&1 || true) && sleep 2 && (createdb -h 127.0.0.1 -p ${AIDEV_DB_PORT:-27555} fixture 2>/dev/null || true)',
  mongo: 'mkdir -p ${AIDEV_DB_DIR:-/tmp/p0-db} && (mongod --dbpath ${AIDEV_DB_DIR:-/tmp/p0-db} --port ${AIDEV_DB_PORT:-27555} --bind_ip 127.0.0.1 --fork --logpath ${AIDEV_DB_DIR:-/tmp/p0-db}/mongod.log >/dev/null 2>&1 || true)',
};
const APPS = '(cd backend && DB_PORT=${AIDEV_DB_PORT:-27555} PORT=${AIDEV_BACKEND_PORT:-5000} node server.js) & cd frontend && API_PORT=${AIDEV_BACKEND_PORT:-5000} exec node server.js';

// variant: 'ok' | 'fixed-backend' (ignores AIDEV_BACKEND_PORT) | 'no-db-start' (declares a database tool but never starts it)
function startCmd(kind, variant = 'ok') {
  if (variant === 'no-db-start') return `echo ${kind === 'pg' ? 'initdb' : 'mongod'} is not started here; ` + APPS;
  if (variant === 'fixed-backend') return DB_START[kind] + ' && (cd backend && FIXED_BACKEND_PORT=${FIXED_BACKEND_PORT:-39871} PORT=${AIDEV_BACKEND_PORT:-5000} DB_PORT=${AIDEV_DB_PORT:-27555} node server.js) & cd frontend && API_PORT=${AIDEV_BACKEND_PORT:-5000} exec node server.js';
  return DB_START[kind] + ' && ' + APPS;
}

function writeProject(dir, kind, variant = 'ok') {
  w(path.join(dir, 'vendor/tiny-dep/package.json'), '{"name":"tiny-dep","version":"1.0.0","main":"index.js"}\n');
  w(path.join(dir, 'vendor/tiny-dep/index.js'), 'module.exports = "tiny";\n');
  for (const part of ['backend', 'frontend']) {
    const delay = Number(process.env.AIDEV_FIXTURE_INSTALL_MS) || 0; // benchmark only: a synthetic install cost (real projects take far longer than this fixture)
    w(path.join(dir, part, 'package.json'), JSON.stringify({ name: part, version: '1.0.0', ...(delay ? { scripts: { postinstall: `node -e "setTimeout(()=>{},${delay})"` } } : {}), dependencies: { 'tiny-dep': 'file:../vendor/tiny-dep' } }, null, 2) + '\n');
    w(path.join(dir, part, 'server.js'), part === 'frontend' ? FRONTEND : variant === 'fixed-backend' ? BACKEND_FIXED : BACKEND(kind));
    cp.execFileSync('npm', ['install', '--package-lock-only', '--offline', '--no-audit', '--no-fund'], { cwd: path.join(dir, part), stdio: 'ignore', env: { ...process.env, PATH: `${NODE22}:${process.env.PATH}` } });
  }
  w(path.join(dir, '.gitignore'), 'node_modules\n');
}

// A platform root that behaves like a real one: real scripts (symlinked), a git project in workspace/code, generated.env.
function platformRoot(kind, variant = 'ok', opts = {}) {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `aidev-p0-${kind}-`));
  const sd = path.join(ROOT, 'scripts'); fs.mkdirSync(sd);
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(sd, f));
  const PROJECT = path.join(ROOT, 'workspace', 'code'); fs.mkdirSync(PROJECT, { recursive: true });
  g(PROJECT, 'init', '-q', '-b', 'main'); writeProject(PROJECT, kind, variant);
  w(path.join(PROJECT, 'tests/modules.json'), '{}\n');
  g(PROJECT, 'add', '-A'); g(PROJECT, 'commit', '-qm', 'fixture');
  const cmd = opts.startCmd || startCmd(kind, variant);
  const env = [`START_CMD='${cmd}'`, 'PORT=3000', 'HEALTH_PATH=/', `INSTALL_CMD='npm ci'`, opts.apiHealth === false ? '' : (kind ? 'API_HEALTH_PATH=/health' : ''), ...(opts.extraEnv || [])].filter(Boolean).join('\n') + '\n';
  w(path.join(ROOT, 'config/generated.env'), env); w(path.join(ROOT, 'config/project.env'), '');
  return { ROOT, PROJECT, startCmd: cmd, base: g(PROJECT, 'rev-parse', 'HEAD') };
}

const STUB_NPM = (real) => `#!/usr/bin/env bash
# audit goes to a fixture file (no registry in tests); everything else is the real npm
if [ "$1" = audit ]; then
  if [ -n "$STUB_AUDIT_JSON" ] && [ -f "$STUB_AUDIT_JSON" ]; then cat "$STUB_AUDIT_JSON"; grep -q '"vulnerabilities": *{ *}' "$STUB_AUDIT_JSON" && exit 0; exit 1; fi
  echo '{"error":{"code":"ENOTFOUND","summary":"getaddrinfo ENOTFOUND registry.npmjs.org"}}'; exit 1
fi
exec ${real} "$@"
`;
function stubBin(root) {
  const bin = path.join(root, '.stubbin'); fs.mkdirSync(bin, { recursive: true });
  const real = which('npm') || path.join(NODE22, 'npm');
  w(path.join(bin, 'npm'), STUB_NPM(real)); fs.chmodSync(path.join(bin, 'npm'), 0o755);
  return bin;
}
const auditJson = (advs) => JSON.stringify({ auditReportVersion: 2, vulnerabilities: Object.fromEntries(advs.map((a) => [a.package, { name: a.package, severity: a.severity, via: [{ source: a.source || 1, name: a.package, dependency: a.package, title: a.title || 'x', url: `https://github.com/advisories/${a.id}`, severity: a.severity }], range: '*', nodes: [] }])) }, null, 2);

// a task in the preflight stage: worktree on the base commit + 6 distinct ports
async function makeTask(core, F, { stage = 'preflight', id = 't-p0' } = {}) {
  const st = { schema: 1, id, title: 'p0 fixture', mode: 'light', stage, approvals: [], log: [], baseSha: F.base, branch: 'aidev/' + id, project: { head: F.base, branch: 'main' }, preflightRequired: true, controls: 'x', ports: { task: {}, baseline: {} } };
  const [a, b, c, d, e, f] = await core.allocPorts(core.PORT_BASE + 2100 + Math.floor(Math.random() * 3000), 6);
  st.ports.task = { app: a, backend: b, db: c }; st.ports.baseline = { app: d, backend: e, db: f };
  const dd = path.join(F.ROOT, '.aidev', 'tasks', id); fs.mkdirSync(dd, { recursive: true });
  g(F.PROJECT, 'worktree', 'add', '-q', '-b', st.branch, path.join(dd, 'code'), F.base);
  w(path.join(dd, 'state.json'), JSON.stringify(st, null, 2)); w(path.join(F.ROOT, '.aidev', 'active'), id + '\n');
  return { st, dir: dd, evidence: path.join(dd, 'evidence') };
}

// run the real CLI against a fixture root. PATH deliberately does NOT contain the database tools (discovery must find them).
function cli(F, args, env = {}, input) {
  const bin = env.STUB ? [stubBin(F.ROOT)] : [];
  const PATH = [...bin, NODE22, '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const r = cp.spawnSync('node', [path.join(REAL, 'scripts/aidev.js'), ...args], { encoding: 'utf8', input, env: { HOME: process.env.HOME, PATH, AIDEV_ROOT: F.ROOT, AIDEV_READY_WAIT_S: '30'  /* a loaded machine needs time to initdb; negative tests lower it */, AIDEV_START_TIMEOUT_S: '120', ...env } });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const portListening = (port) => new Promise((res) => { const s = require('net').connect({ port, host: '127.0.0.1' }); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
const stopAll = (F) => { // belt and braces for tests that fail half way
  try { for (const id of fs.readdirSync(path.join(F.ROOT, '.aidev/tasks'))) for (const r of ['run', 'run-baseline']) { cp.spawnSync('bash', [path.join(REAL, 'scripts/tools.sh'), 'stopdb', path.join(F.ROOT, '.aidev/tasks', id, r, 'db')]); const pf = path.join(F.ROOT, '.aidev/tasks', id, r, 'app.pid'); if (fs.existsSync(pf)) try { process.kill(-Number(fs.readFileSync(pf, 'utf8')), 'SIGTERM'); } catch (e) { /* gone */ } } } catch (e) { /* none */ }
};

module.exports = { REAL, NODE22, have, startCmd, writeProject, platformRoot, makeTask, cli, stubBin, auditJson, portListening, stopAll, w, g, which };
