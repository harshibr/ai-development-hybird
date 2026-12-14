// P2: approval usability (next / argument-less approve / VS Code task) and project-specific test helpers for PostgreSQL and MongoDB.
// Real: the aidev CLI, the hook, the gate, a real pseudo-terminal for typed approvals, real PostgreSQL and MongoDB servers started by
// the platform's own preflight, and the REAL helper templates (login, API, seed, cleanup) executed against them.
// Database tests are skipped (and say so) only when the platform cannot find that database's executables.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');
const fx = require('./helpers/p0-fixtures.js');
const { classify, FIX, fixFor, fourPart } = require('../scripts/aidev-classify.js');

const { w, g } = fx;
const F = fx.platformRoot('pg', 'ok', { helpers: true }); // helpers configured for PostgreSQL; no backend needed for the in-process tests
process.env.AIDEV_ROOT = F.ROOT;
const core = require('../scripts/aidev.js');
const hook = require('../scripts/aidev-hook.js');
const CLI = path.join(fx.REAL, 'scripts/aidev.js');
const ID = 't-p2'; const D = path.join(F.ROOT, '.aidev/tasks', ID);
const roots = [F.ROOT];
process.on('exit', () => { for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch (e) { /* ignore */ } } });

const cli = (args, env = {}, root = F) => fx.cli(root, args, env);
const approveOnboarding = () => { const h = core.onboardingHash(); w(path.join(F.ROOT, '.aidev/onboarding.json'), JSON.stringify({ hash: h, approval: { kind: 'onboarding', hash: h, method: 'tty' } })); };
const pre = (tool, input, agent = 'aidev:tester') => hook.handle({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, agent_type: agent, agent_id: 'a1', cwd: F.ROOT });
const bash = (command, agent) => pre('Bash', { command }, agent);
const denied = (o) => o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny';
function task(stage) {
  fs.rmSync(D, { recursive: true, force: true }); fs.mkdirSync(D, { recursive: true });
  g(F.PROJECT, 'worktree', 'prune');
  cp.spawnSync('git', ['-C', F.PROJECT, 'branch', '-D', 'aidev/' + ID], { stdio: 'ignore' });
  g(F.PROJECT, 'worktree', 'add', '-q', '-b', 'aidev/' + ID, path.join(D, 'code'), F.base);
  const st = { schema: 1, id: ID, title: 'p2 fixture', mode: 'light', noUi: true, stage, approvals: [], log: [], baseSha: F.base, branch: 'aidev/' + ID, project: { head: F.base, branch: 'main' }, ports: { task: { app: 25201, backend: 25202, db: 25203 }, baseline: { app: 25204, backend: 25205, db: 25206 } }, preflightRequired: true, helpersHash: core.helpersEngine() ? core.helpersHashOf(path.join(D, 'code')) : null };
  st.controls = core.controlsManifest().hash; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st)); w(path.join(F.ROOT, '.aidev/active'), ID + '\n'); return st;
}
const noTask = () => { fs.rmSync(path.join(F.ROOT, '.aidev/active'), { force: true }); };

// real pseudo-terminal driver: (needle -> reply) steps
const PY = `
import pty, os, sys, time, select, json
node, cli, args, steps = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])
pid, fd = pty.fork()
if pid == 0: os.execv(node, [node, cli] + args)
buf = b''; sent = 0; end = time.time() + 60
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.3)
    if r:
        try: d = os.read(fd, 65536)
        except OSError: break
        if not d: break
        buf += d
        if sent < len(steps) and steps[sent][0].encode() in buf: os.write(fd, (steps[sent][1] + '\\n').encode()); sent += 1
_, st = os.waitpid(pid, 0)
print(buf.decode(errors='replace')); print('EXIT:%d' % os.waitstatus_to_exitcode(st))`;
function pty(args, steps = []) {
  const r = cp.spawnSync('python3', ['-I', '-c', PY, process.execPath, CLI, JSON.stringify(args), JSON.stringify(steps)], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: F.ROOT }, timeout: 90000 });
  const m = /EXIT:(-?\d+)/.exec(r.stdout || ''); return { out: r.stdout || '', code: m ? +m[1] : -1 };
}

// =================================================================== 1. approval usability
test('next: says exactly what is required and the command, for each situation', () => {
  noTask(); fs.rmSync(path.join(F.ROOT, '.aidev/onboarding.json'), { force: true });
  let r = cli(['next']); assert.strictEqual(r.code, 0); assert.match(r.out, /waiting for you: .*not been reviewed/); assert.match(r.out, /node scripts\/aidev\.js onboard-review/); assert.match(r.out, /node scripts\/aidev\.js approve onboarding/);
  approveOnboarding(); r = cli(['next']); assert.match(r.out, /no task is active/); assert.match(r.out, /node scripts\/aidev\.js init "<requirement>"/);
  task('awaiting_spec_approval'); r = cli(['next']); assert.match(r.out, /waiting for you: the spec of task t-p2/); assert.match(r.out, /run:\s+node scripts\/aidev\.js approve spec/);
  const j = JSON.parse(cli(['next', '--json']).out); assert.strictEqual(j.command, 'node scripts/aidev.js approve spec'); assert.strictEqual(j.pendingApprovals.length, 1);
  const st = task('tests'); r = cli(['next']); assert.match(r.out, /at stage "tests"/);
  st.paused = { reason: 'waiting for a decision', at: 'x' }; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st)); r = cli(['next']); assert.match(r.out, /paused: waiting for a decision/); assert.match(r.out, /node scripts\/aidev\.js resume/);
  delete st.paused; st.blocked = { reason: 'agent_timeout', code: 'agent_timeout', auto: true }; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st)); r = cli(['next']); assert.match(r.out, /BLOCKED/); assert.match(r.out, /aidev\.js blocker/); assert.match(r.out, /aidev\.js unblock/);
});

test('approve (no argument): nothing pending is reported, and nothing is approved', () => {
  task('tests'); approveOnboarding();
  const r = cli(['approve']); assert.strictEqual(r.code, 0); assert.match(r.out, /Nothing is waiting for your approval/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(D, 'state.json'))).approvals.length, 0);
});

test('NEG approve (no argument): more than one pending approval is AMBIGUOUS: refuses to choose, lists each command, approves nothing', () => {
  task('awaiting_spec_approval'); fs.rmSync(path.join(F.ROOT, '.aidev/onboarding.json'), { force: true }); // onboarding AND the spec are pending
  const before = fs.readFileSync(path.join(D, 'state.json'), 'utf8');
  const r = cli(['approve']); assert.notStrictEqual(r.code, 0); assert.match(r.out, /2 approvals are pending and I will not choose/); assert.match(r.out, /approve onboarding/); assert.match(r.out, /approve spec/);
  assert.strictEqual(fs.readFileSync(path.join(D, 'state.json'), 'utf8'), before, 'state unchanged');
  const p = pty(['approve'], [['Type exactly', 'APPROVE spec 00000000']]); assert.notStrictEqual(p.code, 0); assert.doesNotMatch(p.out, /Type exactly/, 'a terminal does not change that: it never reaches the typed-phrase prompt');
  approveOnboarding();
});

test('NEG approve (no argument): a piped shell cannot approve; --attest is refused without a kind', () => {
  task('awaiting_spec_approval'); approveOnboarding(); w(path.join(D, 'spec.md'), '# spec\n');
  let r = cli(['approve'], {}, F); assert.notStrictEqual(r.code, 0); assert.match(r.out, /what failed: This shell is not a terminal/); assert.match(r.out, /command:\s+node scripts\/aidev\.js approve spec/);
  r = cli(['approve', '--attest', 'yes I approve']); assert.notStrictEqual(r.code, 0); assert.match(r.out, /needs a terminal|must name what it approves/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(D, 'state.json'))).approvals.length, 0);
});

test('approve (no argument) + a real terminal: presents the one pending approval and still requires the exact typed phrase; a wrong phrase approves nothing', () => {
  fs.rmSync(path.join(F.ROOT, '.aidev/onboarding.json'), { force: true }); noTask();
  const bad = pty(['approve'], [['Type exactly', 'yes please']]); assert.match(bad.out, /Pending approval: onboarding/); assert.match(bad.out, /Test helpers \(their CONTENT is part of this approval/); assert.match(bad.out, /Not approved/); assert.ok(!fs.existsSync(path.join(F.ROOT, '.aidev/onboarding.json')), 'a wrong phrase approves nothing');
  const good = pty(['approve'], [['Type exactly', `APPROVE onboarding ${core.onboardingHash().slice(0, 8)}`]]); assert.match(good.out, /onboarding commands approved/);
  const rec = JSON.parse(fs.readFileSync(path.join(F.ROOT, '.aidev/onboarding.json'), 'utf8')); assert.strictEqual(rec.approval.method, 'tty'); assert.strictEqual(rec.hash, core.onboardingHash());
});

test('NEG a STALE approval is rejected: the phrase bound to an old hash does not approve a changed document', () => {
  const st = task('awaiting_spec_approval'); approveOnboarding(); w(path.join(D, 'spec.md'), '# spec v1\n');
  const stale = core.sha(Buffer.from('# spec v1\n')).slice(0, 8); // what a human saw earlier
  fs.writeFileSync(path.join(D, 'spec.md'), '# spec v2: changed after the human looked\n');
  const r = pty(['approve'], [['Type exactly', `APPROVE spec ${stale}`]]); assert.match(r.out, /Not approved/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(D, 'state.json'))).approvals.length, 0); assert.ok(st);
});

test('NEG agents keep every approval restriction: approve (with or without a kind), extend, unblock stay denied; next and status are allowed read-only', () => {
  task('awaiting_spec_approval');
  for (const c of ['node scripts/aidev.js approve', 'node scripts/aidev.js approve spec', 'node scripts/aidev.js approve onboarding --attest "x"', 'node scripts/aidev.js extend time tester 10', 'node scripts/aidev.js unblock']) { assert.ok(denied(bash(c, '')), `orchestrator: ${c}`); assert.ok(denied(bash(c, 'aidev:tester')), `subagent: ${c}`); }
  assert.strictEqual(bash('node scripts/aidev.js next', 'aidev:tester'), null, 'a subagent may read what is next'); assert.strictEqual(bash('node scripts/aidev.js status', 'aidev:tester'), null);
  assert.ok(denied(bash('node scripts/aidev.js helpers-render --file x.json', 'aidev:tester')), 'a subagent cannot render helpers either');
});

test('the VS Code task: valid, runs the existing terminal commands in the integrated terminal, and is protected from agents', () => {
  const t = JSON.parse(fs.readFileSync(path.join(fx.REAL, '.vscode/tasks.json'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  const by = Object.fromEntries(t.tasks.map((x) => [x.label, x]));
  assert.strictEqual(by['AIDEV: approve pending'].command, 'node scripts/aidev.js approve'); assert.strictEqual(by['AIDEV: what is next'].command, 'node scripts/aidev.js next');
  for (const x of t.tasks) { assert.strictEqual(x.type, 'shell'); assert.strictEqual(x.presentation.panel, 'dedicated'); assert.strictEqual(x.presentation.focus, true); assert.ok(!/--attest|yes|echo/.test(JSON.stringify(x.command)), 'the task carries no typed phrase and no attestation: the human types it'); }
  assert.ok(denied(pre('Edit', { file_path: path.join(F.ROOT, '.vscode/tasks.json') }, 'aidev:developer'))); assert.ok(denied(pre('Write', { file_path: path.join(F.ROOT, '.vscode/tasks.json') }, '')));
  assert.ok(denied(bash('echo {} > .vscode/tasks.json', 'aidev:developer'))); assert.ok(core.CONTROL_DIRS.includes('.vscode'), 'part of the controls manifest');
});

// =================================================================== 2. helper definition: validation + rendering (no database needed)
const GOOD = { engine: 'postgres', database: 'app', collection: 'users', keyField: 'email', markers: ['aidev-%', '%@example.test'], seed: [{ email: 'aidev-a@example.test', name: 'A' }] };
function render(obj, root = F) { const f = path.join(root.ROOT, 'proposal.json'); fs.writeFileSync(f, typeof obj === 'string' ? obj : JSON.stringify(obj)); return fx.cli(root, ['helpers-render', '--file', f]); }

test('helpers-render: a valid proposal becomes a declarative data.js written by the platform; the original helper templates are untouched', () => {
  noTask(); const tpl = fs.readFileSync(path.join(fx.REAL, 'templates/tests/helpers/data.js'), 'utf8');
  const r = render(GOOD); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /helpers rendered/); assert.match(r.out, /approve onboarding/);
  const out = fs.readFileSync(path.join(F.PROJECT, 'tests/helpers/data.js'), 'utf8'); assert.match(out, /export const DATA = \{/); assert.match(out, /"engine": "postgres"/); assert.doesNotMatch(out, /\b(import|require|eval|function|=>)\b/, 'values only, no code');
  assert.strictEqual(fs.readFileSync(path.join(fx.REAL, 'templates/tests/helpers/data.js'), 'utf8'), tpl); assert.ok(core.helpersEngine() === 'postgres');
  for (const f of core.HELPER_FILES) assert.ok(fs.existsSync(path.join(F.PROJECT, 'tests/helpers', f)), f + ' present');
});
test('NEG helpers-render rejects what could reach real data or run code', () => {
  const bad = [
    ['an unsupported engine', { ...GOOD, engine: 'mysql' }, /engine must be "postgres" or "mongo"/],
    ['an unsafe identifier (SQL injection)', { ...GOOD, collection: 'users; DROP TABLE users' }, /collection must be a plain identifier/],
    ['an unsafe database name', { ...GOOD, database: '../prod' }, /database must be a plain identifier/],
    ['the match-everything marker', { ...GOOD, markers: ['%'] }, /marker "%" is not allowed/],
    ['a real-domain marker', { ...GOOD, markers: ['%@gmail.com'] }, /not allowed/],
    ['no markers', { ...GOOD, markers: [] }, /markers must be a non-empty list/],
    ['a host field', { ...GOOD, host: 'prod-db.internal' }, /unknown field "host"/],
    ['a connection URL field', { ...GOOD, url: 'postgres://u:p@prod/db' }, /unknown field "url"/],
    ['a connection URL as a value', { ...GOOD, seed: [{ email: 'aidev-a@example.test', note: 'postgres://u:p@prod/db' }] }, /no URLs/],
    ['a secret-looking seed field', { ...GOOD, seed: [{ email: 'aidev-a@example.test', api_token: 'abc' }] }, /looks like a secret/],
    ['a seed row that cleanup could not remove', { ...GOOD, seed: [{ email: 'real.customer@acme.com' }] }, /does not match a synthetic marker/],
    ['a non-object proposal', '[1,2]', /must be a JSON object/],
    ['code in a value', { ...GOOD, seed: [{ email: 'aidev-a@example.test', name: { $where: 'x' } }] }, /only short plain values/],
  ];
  const before = fs.readFileSync(path.join(F.PROJECT, 'tests/helpers/data.js'), 'utf8');
  for (const [name, obj, re] of bad) { const r = render(obj); assert.notStrictEqual(r.code, 0, name); assert.match(r.out, re, name); assert.match(r.out, /what failed:/, name + ': the error explains itself'); }
  assert.strictEqual(fs.readFileSync(path.join(F.PROJECT, 'tests/helpers/data.js'), 'utf8'), before, 'nothing was written by a rejected proposal');
  assert.notStrictEqual(cli(['helpers-render', '--file', '/nonexistent.json']).code, 0);
});
test('NEG helpers-render is refused while a task is active (it would silently invalidate the approval mid-task)', () => {
  task('tests'); const r = render(GOOD); assert.notStrictEqual(r.code, 0); assert.match(r.out, /A task is active/);
});
test('helpers-install copies only missing helper files and never overwrites', () => {
  noTask(); const f = path.join(F.PROJECT, 'tests/helpers/db.js'); const mine = '// project-modified\n'; fs.writeFileSync(f, mine); fs.rmSync(path.join(F.PROJECT, 'tests/helpers/api.js'));
  const r = cli(['helpers-install']); assert.strictEqual(r.code, 0); assert.match(r.out, /installed: api\.js/); assert.strictEqual(fs.readFileSync(f, 'utf8'), mine, 'an existing file is never overwritten');
  fs.copyFileSync(path.join(fx.REAL, 'templates/tests/helpers/db.js'), f);
});

// =================================================================== 3. approval binding and protection of the helpers
test('the helper CONTENT is part of the onboarding approval: changing any helper invalidates it, and init refuses with an actionable message', () => {
  noTask(); approveOnboarding(); const h0 = core.onboardingHash();
  for (const f of core.HELPER_FILES) {
    const p = path.join(F.PROJECT, 'tests/helpers', f); const orig = fs.readFileSync(p, 'utf8'); fs.appendFileSync(p, '\n// changed\n');
    assert.notStrictEqual(core.onboardingHash(), h0, f + ' changes the approval hash'); fs.writeFileSync(p, orig);
  }
  assert.strictEqual(core.onboardingHash(), h0, 'restoring the file restores the hash');
  const p = path.join(F.PROJECT, 'tests/helpers/data.js'); const orig = fs.readFileSync(p, 'utf8'); fs.writeFileSync(p, orig.replace('"aidev-%"', '"%@test.test"'));
  const r = cli(['init', 'something']); assert.notStrictEqual(r.code, 0); assert.match(r.out, /what failed: The approved onboarding no longer matches the project/); assert.match(r.out, /likely why:.*approved test helper changed/); assert.match(r.out, /command:\s+node scripts\/aidev\.js onboard-review/);
  assert.deepStrictEqual(X_pending(), ['onboarding'], 'the pending approval is detected'); fs.writeFileSync(p, orig);
});
const X_pending = () => core.X.pendingApprovals().map((x) => x.kind);

test('a project without configured helpers keeps its pre-P2 onboarding hash (existing approvals stay valid)', () => {
  const R = fx.platformRoot('pg'); roots.push(R.ROOT); const r = cli(['onboard-review'], {}, R); assert.strictEqual(r.code, 0); assert.match(r.out, /Test helpers: not configured/);
  const env = fs.readFileSync(path.join(R.ROOT, 'config/generated.env'), 'utf8'); const crypto = require('crypto');
  const legacy = crypto.createHash('sha256').update([env, ''].join('\n--\n') + '\n--\n').digest('hex'); assert.match(r.out, new RegExp('hash: ' + legacy.slice(0, 8)));
});

test('NEG protected helpers: agents cannot edit them (hook), a modification in the worktree fails the gate and is reported by integrity', () => {
  const st = task('implement'); approveOnboarding();
  for (const f of core.HELPER_FILES) for (const agent of ['aidev:tester', 'aidev:developer', '']) assert.ok(denied(pre('Edit', { file_path: path.join(D, 'code/tests/helpers', f) }, agent)), `${agent || 'orchestrator'} may not edit ${f}`);
  assert.ok(denied(bash('echo "export const DATA={}" > .aidev/tasks/t-p2/code/tests/helpers/data.js', 'aidev:tester')) && denied(bash('sed -i s/aidev/x/ tests/helpers/db.js', 'aidev:tester')) && denied(bash('cp /tmp/x tests/helpers/selftest.js', 'aidev:tester')));
  const gate = () => core.evaluateGate(core.loadState(ID)).items.find((i) => i.name === 'helpers_integrity');
  assert.strictEqual(gate().status, 'passed');
  fs.appendFileSync(path.join(D, 'code/tests/helpers/db.js'), '\nexport const _backdoor = true;\n');
  assert.strictEqual(gate().status, 'failed'); assert.match(gate().detail, /changed after it was approved/); assert.strictEqual(gate().mandatory, true);
  assert.ok(core.PROTECTED_IN_CODE.some((r) => r.test('tests/helpers/db.js')), 'detected by the protected-control checks used by freeze-tests and verify');
  g(path.join(D, 'code'), 'checkout', '--', 'tests/helpers/db.js'); assert.strictEqual(gate().status, 'passed'); assert.ok(st);
});

test('preflight fingerprint covers the helpers (an approved-then-changed helper makes an earlier preflight stale)', () => {
  const st = task('preflight'); const a = core.preflightFingerprint(st); st.helpersHash = 'deadbeef'; assert.notStrictEqual(core.preflightFingerprint(st), a);
});

// =================================================================== 4. actionable errors
test('every helper failure maps to a class and a four-part explanation (what failed, why, what to do, the command)', () => {
  const lines = { helpers_isolation: 'HELPERS_FAIL db_owned: x', helpers_config: 'HELPERS_FAIL markers_synthetic: x', helpers_schema: 'HELPERS_FAIL schema_present: x', helpers_auth: 'HELPERS_FAIL auth_and_api: x', helpers_data: 'HELPERS_FAIL cleanup_idempotent: x' };
  for (const [code, text] of Object.entries(lines)) { assert.strictEqual(classify(text).code, code); assert.strictEqual(classify(text + '\ndatabase "x" does not exist').code, code, 'a generic database pattern does not hide it'); }
  for (const [code, f] of Object.entries(FIX)) { for (const k of ['what', 'why', 'todo']) assert.ok(f[k] && f[k].length > 15, `${code}.${k}`); assert.match(f.cmd, /^(node scripts\/aidev\.js |cd |nvm )/, `${code} has an exact command`); }
  const msg = fourPart('a', 'b', 'c', 'd'); assert.match(msg, /what failed: a\nlikely why: {2}b\nwhat to do: {2}c\ncommand: {5}d/);
  for (const c of ['port_in_use', 'tool_missing', 'database', 'connection_refused', 'browser_missing', 'node_version', 'dependency_missing', 'timeout']) assert.ok(fixFor(c), `existing P0 failure ${c} now has an explanation`);
  const iso = fx.platformRoot('pg', 'ok', { startCmd: 'initdb -D /tmp/x && pg_ctl -o "-p 5432" start' }); roots.push(iso.ROOT);
  const ob = cli(['init', 'x'], {}, iso); assert.notStrictEqual(ob.code, 0); assert.match(ob.out, /what failed: Onboarding has not been approved/); assert.match(ob.out, /what to do:/);
});

// =================================================================== 5. real PostgreSQL and MongoDB: helpers generated, validated and executed
for (const kind of ['pg', 'mongo']) {
  const label = kind === 'pg' ? 'PostgreSQL' : 'MongoDB';
  const skip = fx.have[kind]() ? false : `${label} executables are not available on this machine`;
  const mk = () => { const R = fx.platformRoot(kind, 'ok', { auth: true, helpers: true }); roots.push(R.ROOT); return R; };
  const taskEnvOf = (R, id) => { const st = JSON.parse(fs.readFileSync(path.join(R.ROOT, '.aidev/tasks', id, 'state.json'), 'utf8')); return st; };

  test(`${label}: preflight runs the helper validation against the task-owned database and records it as evidence`, { skip }, async () => {
    const R = mk(); try {
      await fx.makeTask(core, R, { id: 't-h1' }); const r = fx.cli(R, ['preflight']);
      assert.strictEqual(r.code, 0, r.out); assert.match(r.out, new RegExp(`helpers: passed \\(${kind === 'pg' ? 'postgres' : 'mongo'} helpers validated against the task-owned database: \\d+ checks passed`));
      const pf = JSON.parse(fs.readFileSync(path.join(R.ROOT, '.aidev/tasks/t-h1/evidence/preflight.json'), 'utf8')); assert.strictEqual(pf.steps.find((s) => s.name === 'helpers').status, 'passed');
      const log = fs.readFileSync(path.join(R.ROOT, '.aidev/tasks/t-h1/logs/helpers-selftest.log'), 'utf8'); const sum = JSON.parse(log.split('\n').filter((l) => l.startsWith('{"ok"')).pop());
      for (const n of ['db_owned', 'db_foreign_rejected', 'schema_present', 'seed', 'cleanup_removes_only_synthetic', 'cleanup_idempotent', 'cleanup_refuses_unowned', 'auth_and_api', 'final_cleanup']) assert.strictEqual(sum.checks.find((c) => c.name === n).ok, true, n);
      const hc = fx.cli(R, ['helpers-check']); assert.match(hc.out, /last validation: passed/);
    } finally { fx.stopAll(R); }
  });

  test(`${label}: the helpers run on their own (seed, authed API, idempotent cleanup) and REFUSE every database that is not this task's`, { skip }, async () => {
    const R = mk(); try {
      await fx.makeTask(core, R, { id: 't-h2' }); assert.strictEqual(fx.cli(R, ['preflight']).code, 0); assert.strictEqual(fx.cli(R, ['exec', '--', 'scripts/app.sh', 'start']).code, 0, 'task stack up for the probe'); assert.strictEqual(fx.cli(R, ['exec', '--baseline', '--', 'scripts/app.sh', 'start']).code, 0, 'baseline stack up: a REAL foreign database to refuse');
      // run helper code with the exact runtime environment the platform gives a task (`aidev exec` = task env), here from a probe script
      const st = taskEnvOf(R, 't-h2'); const probe = path.join(R.ROOT, '.aidev/tasks/t-h2/code/tests/probe-p2.mjs');
      const script = (body) => { fs.writeFileSync(probe, `import * as db from './helpers/db.js'; import { apiLogin, authed } from './helpers/api.js'; import { DATA } from './helpers/data.js';\nconst out = {}; try { ${body} } catch (e) { out.error = e.message; }\nconsole.log('OUT ' + JSON.stringify(out));`);
        const env = { PATH: process.env.PATH }; for (const l of fx.cli(R, ['env']).out.split('\n')) { const m = /^([A-Z_]+)=(.*)$/.exec(l.trim()); if (m) env[m[1]] = m[2]; } env.API_URL = `http://127.0.0.1:${env.AIDEV_BACKEND_PORT}`;
        const r = cp.spawnSync('node', [probe], { encoding: 'utf8', env, cwd: path.dirname(probe) }); const m = /OUT (.*)/.exec(r.stdout || ''); return m ? JSON.parse(m[1]) : { raw: (r.stdout || '') + (r.stderr || '') }; };
      let o = script(`out.seeded = db.seedAll(); out.count = db.count(); const s = await apiLogin('admin'); const me = await authed(s).get('/api/me'); out.me = me.status; out.email = s.email; out.count2 = db.count(); out.c1 = db.cleanup().removed; out.c2 = db.cleanup().removed; out.after = db.count();`);
      assert.strictEqual(o.seeded, 2, JSON.stringify(o)); assert.strictEqual(o.count, 2); assert.strictEqual(o.me, 200); assert.match(o.email, /^aidev-admin-.*@example\.test$/); assert.strictEqual(o.count2, 3); assert.strictEqual(o.c1, 3); assert.strictEqual(o.c2, 0, 'cleanup is idempotent'); assert.strictEqual(o.after, 0);
      // ---- unsafe access is blocked (nothing is executed against an unverified database)
      const bports = st.ports.baseline; const tp = st.ports.task;
      o = script(`process.env.AIDEV_DB_PORT = '${bports.db}'; try { db.cleanup(); out.ran = true; } catch (e) { out.err = e.message; }`); assert.ok(o.err && /data (folder|directory)|not the task|belongs/i.test(o.err) && !o.ran, 'the baseline server is not the task database: ' + JSON.stringify(o));
      o = script(`process.env.AIDEV_RUNTIME = 'baseline'; try { db.seedAll(); out.ran = true; } catch (e) { out.err = e.message; }`); assert.ok(o.err && !o.ran, 'runtime/folder mismatch refused: ' + JSON.stringify(o));
      o = script(`process.env.AIDEV_DB_DIR = '/var/lib/postgresql/16/main'; try { db.count(); out.ran = true; } catch (e) { out.err = e.message; }`); assert.ok(o.err && !o.ran, 'a system database folder is refused: ' + JSON.stringify(o));
      o = script(`delete process.env.AIDEV_RUNTIME; try { db.cleanup(); out.ran = true; } catch (e) { out.err = e.message; }`); assert.match(o.err || '', /AIDEV_RUNTIME/); assert.ok(!o.ran);
      o = script(`process.env.AIDEV_TASK_ID = 'another-task'; try { db.cleanup(); out.ran = true; } catch (e) { out.err = e.message; }`); assert.ok(o.err && !o.ran, 'a different task id is refused: ' + JSON.stringify(o));
      // a production-looking URL in the environment is neither used nor trusted: connections are made only to 127.0.0.1 on the task's own port
      o = script(`process.env.DATABASE_URL = 'postgres://prod:secret@prod-db.example.com:5432/app'; process.env.MONGO_URL = 'mongodb://prod.example.com/app'; out.n = db.count();`); assert.strictEqual(o.n, 0, JSON.stringify(o));
      // API helper refuses a non-local API (never creates users on staging or a live site)
      o = script(`process.env.API_URL = 'https://staging.example.com'; try { await apiLogin('user'); out.ran = true; } catch (e) { out.err = e.message; }`); assert.match(o.err || '', /refusing staging\.example\.com/); assert.ok(!o.ran);
      // cleanup only ever deletes synthetic rows
      o = script(`db._insertRaw({ [DATA.keyField]: 'real.customer@acme.com' }); db.seedAll(); db.cleanup(); out.real = db._existsExact('real.customer@acme.com'); db._deleteExact('real.customer@acme.com');`); assert.strictEqual(o.real, true, 'a non-synthetic row survives cleanup: ' + JSON.stringify(o));
      o = script(`db._insertRaw({ [DATA.keyField]: 'x' }); out.n = 1;`); fs.rmSync(probe); assert.ok(tp);
    } finally { fx.stopAll(R); }
  });

  test(`NEG ${label}: a SEPARATELY CREATED disposable foreign database (outside any task, holding a synthetic-looking canary) is never touched, not even by spoofed settings`, { skip }, async () => {
    const R = mk(); const rep = Object.fromEntries(cp.spawnSync('bash', [path.join(fx.REAL, 'scripts/tools.sh'), 'report'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((l) => l.split('=')));
    const fdir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-foreign-')); roots.push(fdir); const fport = await core.freePort(30100 + Math.floor(Math.random() * 1500));
    const stopForeign = () => { if (kind === 'pg') cp.spawnSync(rep.pg_ctl, ['-D', path.join(fdir, 'db'), 'stop', '-m', 'immediate', '-s']); else { const pid = (fs.existsSync(path.join(fdir, 'db/mongod.lock')) ? fs.readFileSync(path.join(fdir, 'db/mongod.lock'), 'utf8').trim() : ''); if (/^\d+$/.test(pid)) try { process.kill(Number(pid)); } catch (e) { /* gone */ } } };
    try {
      fs.mkdirSync(path.join(fdir, 'db'));
      if (kind === 'pg') {
        assert.strictEqual(cp.spawnSync(rep.initdb, ['-D', path.join(fdir, 'db'), '--no-locale', '-A', 'trust'], { encoding: 'utf8' }).status, 0);
        assert.strictEqual(cp.spawnSync(rep.pg_ctl, ['-D', path.join(fdir, 'db'), '-o', `-p ${fport} -k ${fdir}`, '-l', path.join(fdir, 'pg.log'), '-w', 'start'], { encoding: 'utf8' }).status, 0);
        for (const q of ['create database fixture', ]) cp.spawnSync(rep.psql, ['-h', '127.0.0.1', '-p', String(fport), '-d', 'postgres', '-c', q]);
        cp.spawnSync(rep.psql, ['-h', '127.0.0.1', '-p', String(fport), '-d', 'fixture', '-c', "create table users (email text primary key, password text); insert into users values ('aidev-canary@example.test','x')"]);
      } else {
        assert.strictEqual(cp.spawnSync(rep.mongod, ['--dbpath', path.join(fdir, 'db'), '--port', String(fport), '--bind_ip', '127.0.0.1', '--fork', '--logpath', path.join(fdir, 'mongod.log')], { encoding: 'utf8' }).status, 0);
        cp.spawnSync(rep.mongosh, ['--quiet', '--port', String(fport), 'fixture', '--eval', 'db.users.insertOne({email:"aidev-canary@example.test"})']);
      }
      const canary = () => (kind === 'pg' ? cp.spawnSync(rep.psql, ['-h', '127.0.0.1', '-p', String(fport), '-d', 'fixture', '-tAc', 'select count(*) from users']).stdout.toString().trim() : cp.spawnSync(rep.mongosh, ['--quiet', '--port', String(fport), 'fixture', '--eval', 'print(db.users.countDocuments({}))']).stdout.toString().trim());
      assert.strictEqual(canary(), '1', 'the foreign database holds its canary');
      await fx.makeTask(core, R, { id: 't-f1' }); assert.strictEqual(fx.cli(R, ['preflight']).code, 0); assert.strictEqual(fx.cli(R, ['exec', '--', 'scripts/app.sh', 'start']).code, 0, 'the task stack is up');
      const probe = path.join(R.ROOT, '.aidev/tasks/t-f1/code/tests/probe-f.mjs');
      const envOf = () => { const env = { PATH: process.env.PATH }; for (const l of fx.cli(R, ['env']).out.split('\n')) { const m = /^([A-Z_]+)=(.*)$/.exec(l.trim()); if (m) env[m[1]] = m[2]; } env.API_URL = `http://127.0.0.1:${env.AIDEV_BACKEND_PORT}`; return env; };
      const attempt = (override, body = 'db.cleanup(); out.ran = true;') => { fs.writeFileSync(probe, `import * as db from './helpers/db.js';\nconst out = {}; try { ${body} } catch (e) { out.err = e.message; }\nconsole.log('OUT ' + JSON.stringify(out));`);
        const r = cp.spawnSync('node', [probe], { encoding: 'utf8', env: { ...envOf(), ...override }, cwd: path.dirname(probe) }); const m = /OUT (.*)/.exec(r.stdout || ''); return m ? JSON.parse(m[1]) : { raw: (r.stdout || '') + (r.stderr || '') }; };
      const ENV = envOf(); const taskDb = ENV.AIDEV_DB_DIR;
      // 1. the task's own settings but the FOREIGN server's port
      let o = attempt({ AIDEV_DB_PORT: String(fport) }); assert.ok(o.err && !o.ran, '1: ' + JSON.stringify(o));
      // 2. everything points at the foreign database (port + folder + a task-looking id)
      o = attempt({ AIDEV_DB_PORT: String(fport), AIDEV_DB_DIR: path.join(fdir, 'db') }); assert.ok(o.err && !o.ran, '2: ' + JSON.stringify(o));
      // 3. a folder NAMED like this task's database that is really a symlink to the foreign database
      const fake = path.join(fdir, '.aidev/tasks/t-f1/run'); fs.mkdirSync(fake, { recursive: true }); fs.symlinkSync(path.join(fdir, 'db'), path.join(fake, 'db'));
      o = attempt({ AIDEV_DB_PORT: String(fport), AIDEV_DB_DIR: path.join(fake, 'db') }); assert.ok(o.err && !o.ran, '3 (symlink disguised as the task folder): ' + JSON.stringify(o));
      // 4. production-looking connection settings change nothing
      o = attempt({ DATABASE_URL: `postgres://u:p@127.0.0.1:${fport}/fixture`, MONGO_URL: `mongodb://127.0.0.1:${fport}/fixture`, PGPORT: String(fport), PGHOST: '127.0.0.1', MONGODB_URI: `mongodb://127.0.0.1:${fport}/fixture` }, 'out.n = db.count(); db.cleanup(); out.ran = true;'); assert.strictEqual(o.n, 0, '4: counts the TASK database (empty after the earlier cleanup), not the one named in the environment: ' + JSON.stringify(o));
      // 5. seed against the foreign database
      o = attempt({ AIDEV_DB_PORT: String(fport) }, 'db.seedAll(); out.ran = true;'); assert.ok(o.err && !o.ran, '5: ' + JSON.stringify(o));
      assert.strictEqual(canary(), '1', 'the foreign database was never touched: its synthetic-looking canary row survived every attempt'); assert.ok(taskDb);
    } finally { stopForeign(); fx.stopAll(R); }
  });

  test(`NEG ${label}: a broken helper definition fails preflight with an actionable, classified message and the tester never starts`, { skip }, async () => {
    const R = fx.platformRoot(kind, 'ok', { auth: true, helpers: { ...fx.DATA_DEFAULT(kind), collection: 'no_such_table' } }); roots.push(R.ROOT); try {
      await fx.makeTask(core, R, { id: 't-h3' }); const r = fx.cli(R, ['preflight']);
      assert.notStrictEqual(r.code, 0); assert.match(r.out, /helpers: failed \(HELPERS_FAIL schema_present/); assert.match(r.out, /PREFLIGHT FAILED \(helpers\)\. The tester must NOT start/);
      assert.match(r.out, /failure class: infrastructure \(helpers_schema\)/); assert.match(r.out, /what failed: The users table\/collection does not exist/); assert.match(r.out, /likely why:/); assert.match(r.out, /what to do:/); assert.match(r.out, /command:\s+node scripts\/aidev\.js preflight/);
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(R.ROOT, '.aidev/tasks/t-h3/evidence/preflight.json'), 'utf8')).status, 'failed'); assert.match(fx.cli(R, ['helpers-check']).out, /last validation: failed/);
      const adv = fx.cli(R, ['advance']); assert.notStrictEqual(adv.code, 0, 'the stage cannot advance past a failed preflight');
    } finally { fx.stopAll(R); }
  });

  test(`NEG ${label}: validation fails when the API does not authenticate (login helper proves the real routes)`, { skip }, async () => {
    const R = fx.platformRoot(kind, 'ok', { auth: false, helpers: true }); roots.push(R.ROOT); try { // backend without auth routes
      await fx.makeTask(core, R, { id: 't-h4' }); const r = fx.cli(R, ['preflight']); assert.notStrictEqual(r.code, 0); assert.match(r.out, /HELPERS_FAIL (auth_and_api|schema_present)/);
    } finally { fx.stopAll(R); }
  });
}

test('NEG helper selftest unconfigured / non-synthetic data is not silently accepted', () => {
  const dir = path.join(F.PROJECT, 'tests/helpers'); const orig = fs.readFileSync(path.join(dir, 'data.js'), 'utf8');
  try {
    fs.writeFileSync(path.join(dir, 'data.js'), orig.replace('"aidev-%"', '"%"').replace('"%@example.test"', '"%"')); fs.writeFileSync(path.join(F.PROJECT, 'tests/package.json'), '{"type":"module"}\n');
    const r = cp.spawnSync('node', [path.join(dir, 'selftest.js')], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /HELPERS_FAIL markers_synthetic/); assert.match(r.stdout, /HELPERS_FAIL db_owned/, 'no runtime environment: the database is not proven, nothing executes');
  } finally { fs.writeFileSync(path.join(dir, 'data.js'), orig); }
  const un = cp.spawnSync('node', [path.join(fx.REAL, 'templates/tests/helpers/selftest.js')], { encoding: 'utf8', env: { PATH: process.env.PATH } }); assert.strictEqual(un.status, 0); assert.match(un.stdout, /"configured":false/);
});

// =================================================================== 6. onboarding proposes helpers (model stubbed: it only ever returns JSON values)
function onboardWith(answer) {
  const R = fx.platformRoot('pg'); roots.push(R.ROOT); const bin = path.join(R.ROOT, '.fakebin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env bash\ncat <<'JSON'\n${answer}\nJSON\n`); fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const r = cp.spawnSync('bash', [path.join(R.ROOT, 'scripts/onboard-helpers.sh')], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}`, AIDEV_ROOT: R.ROOT } });
  return { R, out: (r.stdout || '') + (r.stderr || ''), code: r.status };
}
test('onboarding: a valid model proposal is rendered into helpers (unapproved: the onboarding hash changes, so a human must approve)', () => {
  const R0 = fx.platformRoot('pg'); roots.push(R0.ROOT); const h0 = cli(['onboard-review'], {}, R0).out.match(/hash: (\w+)/)[1];
  const { R, out, code } = onboardWith('Here you go:\n' + JSON.stringify(GOOD));
  assert.strictEqual(code, 0, out); assert.match(out, /Test helpers rendered \(unapproved\)/);
  assert.match(fs.readFileSync(path.join(R.PROJECT, 'tests/helpers/data.js'), 'utf8'), /"collection": "users"/);
  const h1 = cli(['onboard-review'], {}, R).out.match(/hash: (\w+)/)[1]; assert.notStrictEqual(h1, h0, 'the approval must be given again');
  assert.match(cli(['init', 'x'], {}, R).out, /Onboarding has not been approved/);
});
test('NEG onboarding: a model proposal with a host / broad marker is rejected and installs nothing; "unknown" proposes nothing; none of it is fatal', () => {
  let r = onboardWith(JSON.stringify({ ...GOOD, host: 'prod-db', markers: ['%'] })); assert.strictEqual(r.code, 0); assert.match(r.out, /the proposal was rejected; nothing was installed/); assert.ok(!fs.existsSync(path.join(r.R.PROJECT, 'tests/helpers/data.js')) || !/postgres/.test(fs.readFileSync(path.join(r.R.PROJECT, 'tests/helpers/data.js'), 'utf8')));
  r = onboardWith('{"unknown":true}'); assert.strictEqual(r.code, 0); assert.match(r.out, /no usable proposal/);
  r = onboardWith('I could not read it, sorry'); assert.strictEqual(r.code, 0); assert.match(r.out, /no usable proposal/);
});

// =================================================================== 7. stabilization regression: an open database port is not a ready database
// Root cause of the flaky preflight tests: the platform treated "the port accepts TCP" as the moment to run ONE pg_isready; PostgreSQL
// accepts connections on its port while it is still starting up (pg_isready exit 1), so a loaded machine failed the preflight at random.
{
  const skip = fx.have.pg() ? false : 'PostgreSQL executables are not available on this machine';
  const stubIsReady = (R, alwaysBusy) => {
    const bin = path.join(R.ROOT, '.pgstub'); fs.mkdirSync(bin, { recursive: true }); const count = path.join(bin, 'calls');
    const real = Object.fromEntries(cp.spawnSync('bash', [path.join(fx.REAL, 'scripts/tools.sh'), 'report'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((l) => l.split('='))).pg_isready;
    fs.writeFileSync(path.join(bin, 'pg_isready'), `#!/usr/bin/env bash\necho x >> ${count}\nn=$(wc -l < ${count})\n${alwaysBusy ? 'exit 1' : `[ "$n" -le 3 ] && exit 1\nexec ${real} "$@"`}\n`); fs.chmodSync(path.join(bin, 'pg_isready'), 0o755);
    return { bin, calls: () => (fs.existsSync(count) ? fs.readFileSync(count, 'utf8').split('\n').filter(Boolean).length : 0), PATH: `${bin}:${fx.NODE22}:/usr/local/bin:/usr/bin:/bin` };
  };
  test('REGRESSION PostgreSQL still starting (pg_isready exit 1 while the port is open): preflight waits for real readiness and then passes', { skip }, async () => {
    const R = fx.platformRoot('pg', 'ok'); roots.push(R.ROOT); try {
      const s = stubIsReady(R, false); await fx.makeTask(core, R, { id: 't-r1' }); const r = fx.cli(R, ['preflight'], { PATH: s.PATH });
      assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /task_database: passed \(PostgreSQL on port \d+ is ready/); assert.ok(s.calls() > 3, `polled the readiness probe (${s.calls()} calls)`);
    } finally { fx.stopAll(R); }
  });
  test('REGRESSION NEG a database that never becomes ready still FAILS preflight within the readiness budget, with an explanation', { skip }, async () => {
    const R = fx.platformRoot('pg', 'ok'); roots.push(R.ROOT); try {
      const s = stubIsReady(R, true); await fx.makeTask(core, R, { id: 't-r2' }); const r = fx.cli(R, ['preflight'], { PATH: s.PATH, AIDEV_READY_WAIT_S: '3' });
      assert.notStrictEqual(r.code, 0); assert.match(r.out, /task_database: failed \(port \d+ is open but PostgreSQL is still not ready after 3s \(pg_isready exit 1: rejecting connections, still starting up\)/); assert.match(r.out, /The tester must NOT start/);
    } finally { fx.stopAll(R); }
  });
}
