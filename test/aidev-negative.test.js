// Negative tests: invalid baseline failures, unauthorised control changes and approval binding must be REJECTED.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const CLI = path.join(__dirname, '..', 'scripts', 'aidev.js');
const root0 = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-neg-'));
process.env.AIDEV_ROOT = root0;
const core = require('../scripts/aidev.js');

const mk = (tests) => ({ steps: [{ name: 'pw-x', status: 'failed' }], tests });
const T = (file, error, status = 'failed') => ({ file, title: 't', status, error });
const api = [{ file: 'api/a.spec.js', kind: 'behavior', reason: 'r' }];
const ui = [{ file: 'e2e/a.spec.js', kind: 'behavior', reason: 'r', failureMatches: 'Clear completed' }];
const verdict = (tests, exps) => core.judgeBaseline(mk(tests), exps).verdict;

test('NEG baseline: unrelated UI timeout (other element) is not accepted', () => {
  const err = "Test timeout of 30000ms exceeded.\nlocator.click: Test timeout\n - waiting for getByRole('button', { name: 'Something else' })";
  assert.strictEqual(verdict([T('e2e/a.spec.js', err)], ui), 'inconclusive');
});
test('NEG baseline: UI timeout of the right element but with an infrastructure error is not accepted', () => {
  for (const infra of ['net::ERR_CONNECTION_REFUSED', 'ECONNREFUSED 127.0.0.1:34100', 'browserType.launch: Executable doesn\'t exist', 'Target page, context or browser has been closed'])
    assert.strictEqual(verdict([T('e2e/a.spec.js', `Test timeout of 30000ms exceeded.\n- waiting for getByRole('button', { name: 'Clear completed' })\n${infra}`)], ui), 'inconclusive', infra);
});
test('NEG baseline: application startup failure (no results) is not accepted', () => {
  assert.strictEqual(core.judgeBaseline({ steps: [], tests: [] }, api).verdict, 'inconclusive');
  assert.strictEqual(core.judgeBaseline({ steps: [{ name: 'pw-x', status: 'failed' }], tests: [] }, api).verdict, 'inconclusive');
});
test('NEG baseline: database / server faults are not accepted as "missing behaviour"', () => {
  assert.strictEqual(verdict([T('api/a.spec.js', 'MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017')], api), 'inconclusive');
  assert.strictEqual(verdict([T('api/a.spec.js', 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500')], api), 'inconclusive', '5xx without a declared reason');
  assert.strictEqual(verdict([T('api/a.spec.js', 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 503')], api), 'inconclusive');
  assert.strictEqual(verdict([T('api/a.spec.js', 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 500')], [{ ...api[0], failureMatches: 'Received: 500' }]), 'red_for_expected_reason', 'allowed only when the tester declared it');
});
test('NEG baseline: syntax / import / typo errors are not accepted', () => {
  for (const e of ['SyntaxError: Unexpected token }', "Error: Cannot find module '../helpers/nope.js'", 'ReferenceError: foo is not defined', 'TypeError: x.y is not a function'])
    assert.strictEqual(verdict([T('api/a.spec.js', e)], api), 'inconclusive', e);
});
test('NEG baseline: a passing behavioural test, a skipped test and a failing regression test are rejected', () => {
  assert.strictEqual(verdict([T('api/a.spec.js', '', 'passed')], api), 'rejected');
  assert.strictEqual(verdict([T('api/a.spec.js', 'expect(received).toBe(expected)\nExpected: 200\nReceived: 400'), T('api/a.spec.js', '', 'skipped')], api), 'rejected');
  assert.strictEqual(verdict([T('api/r.spec.js', 'expect(received).toBe(expected)\nExpected: 204\nReceived: 400')], [{ file: 'api/r.spec.js', kind: 'regression', reason: 'r' }]), 'rejected');
});
test('POS control: the expected UI failure IS accepted (so the negatives above are not trivially true)', () => {
  assert.strictEqual(verdict([T('e2e/a.spec.js', "Test timeout of 30000ms exceeded.\nlocator.click: Test timeout of 30000ms exceeded.\n  - waiting for getByRole('button', { name: 'Clear completed', exact: true })")], ui), 'red_for_expected_reason');
});

// ---- control changes and approvals, through the real CLI against a throwaway root
function fixtureRoot() {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-ctl-'));
  fs.mkdirSync(path.join(r, 'scripts')); fs.writeFileSync(path.join(r, 'scripts', 'x.sh'), 'echo one\n');
  const tdir = path.join(r, '.aidev/tasks/t1'); fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(r, '.aidev/active'), 't1\n');
  const env = { ...process.env, AIDEV_ROOT: r };
  const m = JSON.parse(cp.spawnSync('node', ['-e', `process.env.AIDEV_ROOT=${JSON.stringify(r)};const c=require(${JSON.stringify(CLI)});console.log(JSON.stringify(c.controlsManifest()))`], { encoding: 'utf8', env }).stdout);
  fs.writeFileSync(path.join(tdir, 'controls.json'), JSON.stringify(m));
  const st = { schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'verify', approvals: [], log: [], controls: m.hash };
  fs.writeFileSync(path.join(tdir, 'state.json'), JSON.stringify(st));
  fs.mkdirSync(path.join(tdir, 'evidence'));
  fs.writeFileSync(path.join(tdir, 'evidence/verify.json'), JSON.stringify({ fingerprint: 'x', checks: { controls_intact: { status: 'passed' } } }));
  const run = (args) => cp.spawnSync('node', [CLI, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = () => JSON.parse(fs.readFileSync(path.join(tdir, 'state.json'), 'utf8'));
  const ctl = () => JSON.parse(run(['gate', '--json']).stdout).items.find((i) => i.name === 'controls_intact');
  return { r, run, state, ctl };
}

test('NEG controls: an unauthorised control-file change fails the gate immediately (checked live, not from the last verify)', () => {
  const f = fixtureRoot();
  assert.strictEqual(f.ctl().status, 'passed');
  fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo two\n');
  assert.strictEqual(f.ctl().status, 'failed');
});
test('NEG controls: controls-accept without a human (no TTY, no attestation) records nothing and exits non-zero', () => {
  const f = fixtureRoot(); fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo two\n');
  const before = JSON.stringify(f.state());
  const res = f.run(['controls-accept']);
  assert.notStrictEqual(res.status, 0); assert.match(res.stderr, /needs a human at a terminal/);
  assert.strictEqual(JSON.stringify(f.state()), before, 'state untouched'); assert.strictEqual(f.ctl().status, 'failed');
});
test('controls-accept lists the exact changed files; an attested approval is bound to the new manifest hash', () => {
  const f = fixtureRoot(); fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo two\n'); fs.writeFileSync(path.join(f.r, 'scripts', 'new.sh'), 'echo n\n');
  const res = f.run(['controls-accept', '--attest', 'fixture test']);
  assert.strictEqual(res.status, 0); assert.match(res.stdout, /modified scripts\/x\.sh/); assert.match(res.stdout, /added\s+scripts\/new\.sh/);
  const st = f.state(); const a = st.approvals.find((x) => x.kind === 'controls');
  assert.ok(a && a.hash === st.controls, 'approval hash == accepted manifest hash'); assert.strictEqual(a.method, 'attested');
  assert.deepStrictEqual(st.controlsAccepted[0].files, ['scripts/new.sh', 'scripts/x.sh']);
});
test('NEG controls: a modification AFTER acceptance invalidates it', () => {
  const f = fixtureRoot(); fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo two\n');
  f.run(['controls-accept', '--attest', 'fixture test']);
  fs.writeFileSync(path.join(f.r, '.aidev/tasks/t1/evidence/verify.json'), JSON.stringify({ fingerprint: 'x', checks: { controls_intact: { status: 'passed' } } })); // as if verify re-ran
  assert.strictEqual(f.ctl().status, 'passed');
  fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo three (sneaky)\n');
  assert.strictEqual(f.ctl().status, 'failed');
});
test('NEG controls: a state file claiming accepted controls with no matching approval record fails the gate', () => {
  const f = fixtureRoot(); const p = path.join(f.r, '.aidev/tasks/t1/state.json'); const st = f.state();
  fs.writeFileSync(path.join(f.r, 'scripts', 'x.sh'), 'echo two\n');
  const m = JSON.parse(cp.spawnSync('node', ['-e', `process.env.AIDEV_ROOT=${JSON.stringify(f.r)};console.log(JSON.stringify(require(${JSON.stringify(CLI)}).controlsManifest()))`], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: f.r } }).stdout);
  st.controls = m.hash; st.controlsAccepted = [{ files: ['scripts/x.sh'], hash: m.hash.slice(0, 12) }]; fs.writeFileSync(p, JSON.stringify(st));
  assert.strictEqual(f.ctl().status, 'failed');
});
test('hook: agents cannot run controls-accept, approve, or edit the control files', () => {
  const hook = require('../scripts/aidev-hook.js');
  const pre = (tool_name, tool_input, agent_type) => hook.handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, agent_type, cwd: root0 });
  assert.strictEqual(pre('Bash', { command: 'node scripts/aidev.js controls-accept --attest ok' }).hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(pre('Edit', { file_path: path.join(root0, 'scripts/aidev.js') }, 'aidev:developer').hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(pre('Edit', { file_path: path.join(root0, 'test/aidev.test.js') }, 'aidev:developer').hookSpecificOutput.permissionDecision, 'deny');
});
test('no mandatory gate item was removed', () => {
  fs.mkdirSync(path.join(root0, '.aidev/tasks/t9'), { recursive: true });
  const g = JSON.parse(cp.spawnSync('node', [CLI, 'gate', '--json'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: fixtureRoot().r } }).stdout);
  const names = g.items.map((i) => i.name);
  for (const n of ['spec_approved', 'plan_approved', 'worktree_isolated', 'baseline_red_for_expected_reason', 'tests_unchanged_since_baseline', 'new_tests', 'regression', 'test_integrity', 'security', 'browser', 'controls_intact', 'independent_review']) assert.ok(names.includes(n), n);
  assert.ok(g.items.filter((i) => i.mandatory).length >= 12);
});

test('rework: archives review+verify evidence, revokes final approval, returns to implement; refused at other stages', () => {
  const f = fixtureRoot(); const tdir = path.join(f.r, '.aidev/tasks/t1'); const set = (o) => fs.writeFileSync(path.join(tdir, 'state.json'), JSON.stringify({ ...f.state(), ...o }));
  set({ stage: 'created' });
  assert.notStrictEqual(f.run(['rework']).status, 0, 'refused outside verify/review/final');
  fs.writeFileSync(path.join(tdir, 'evidence/review.json'), '{"verdict":"changes_requested"}');
  set({ stage: 'review', approvals: [{ kind: 'final', hash: 'h' }, { kind: 'spec', hash: 's' }] });
  const res = f.run(['rework', 'reviewer found a gap']); assert.strictEqual(res.status, 0, res.stderr);
  const st = f.state();
  assert.strictEqual(st.stage, 'implement');
  assert.ok(st.approvals.find((a) => a.kind === 'final').revoked); assert.ok(!st.approvals.find((a) => a.kind === 'spec').revoked, 'spec approval untouched');
  assert.deepStrictEqual(fs.readdirSync(path.join(tdir, 'evidence/archive')).sort(), ['01-review.json', '01-verify.json']);
  assert.ok(!fs.existsSync(path.join(tdir, 'evidence/review.json')), 'stale review removed from the gate');
});
