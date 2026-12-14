// P0 integration of the gates: baseline-verify and verify with STUB test/security scripts (no browser, no registry).
// What is real here: the aidev CLI, the state machine, the failure classification, the bounded-failure budget, the baseline
// worktree, the advisory baseline hand-over to security-check.sh, and the hook. What is stubbed: run-tests.sh, test-integrity.sh
// and security-check.sh (they only print what a test controls), so these tests prove the WIRING, not Playwright or npm audit.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const fx = require('./helpers/p0-fixtures.js');

const F = fx.platformRoot('pg');
process.env.AIDEV_ROOT = F.ROOT;
const core = require('../scripts/aidev.js');
const hook = require('../scripts/aidev-hook.js');
const ID = 't-gate'; const D = path.join(F.ROOT, '.aidev/tasks', ID); const STUB = path.join(F.ROOT, 'stub');
process.on('exit', () => { try { fs.rmSync(F.ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
const w = fx.w;

// --- stub scripts replace three symlinks; everything else stays the real script
const RUN = `#!/usr/bin/env bash
R="$(cd "$(dirname "$0")/.." && pwd)"; out=""; mode=all
for ((i=1;i<=$#;i++)); do a="\${!i}"; [ "$a" = "--json" ] && { j=$((i+1)); out="\${!j}"; }; [ "$a" = focus ] && mode=focus; done
[ "$mode" = focus ] && { [ "$AIDEV_RUNTIME" = baseline ] && mode=baseline || mode=new; }
echo "$mode runtime=$AIDEV_RUNTIME base_url=$BASE_URL api_url=\${API_URL:-}" >> "$R/stub/calls.log"
[ -f "$R/stub/$mode.json" ] && [ -n "$out" ] && cp "$R/stub/$mode.json" "$out"
[ -f "$R/stub/$mode.say" ] && cat "$R/stub/$mode.say"
exit "$(cat "$R/stub/$mode.rc" 2>/dev/null || echo 0)"
`;
const SEC = `#!/usr/bin/env bash
R="$(cd "$(dirname "$0")/.." && pwd)"
echo "security baseline_env=\${AIDEV_DEP_AUDIT_BASELINE:-none}" >> "$R/stub/calls.log"
cat "$R/stub/security.out" 2>/dev/null; exit "$(cat "$R/stub/security.rc" 2>/dev/null || echo 0)"
`;
for (const [f, body] of [['run-tests.sh', RUN], ['security-check.sh', SEC], ['test-integrity.sh', '#!/usr/bin/env bash\nexit 0\n']]) { const p = path.join(F.ROOT, 'scripts', f); fs.rmSync(p, { force: true }); w(p, body); fs.chmodSync(p, 0o755); }

const T = (status, error = '') => ({ file: 'api/x.spec.js', title: 'x works', status, error });
const result = (tests, status) => JSON.stringify({ status, summary: { tests: { passed: tests.filter((t) => t.status === 'passed').length, failed: tests.filter((t) => t.status === 'failed').length, skipped: 0 } }, steps: [{ name: 'pw', status }], tests });
const stub = (name, ext, v) => w(path.join(STUB, `${name}.${ext}`), String(v));
const ASSERT = 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 404';
const g = fx.g;
let first = true;

function reset(stage, opts = {}) { // a task in `stage` with a worktree on the base commit, one new spec file, frozen
  fs.rmSync(STUB, { recursive: true, force: true }); fs.mkdirSync(STUB, { recursive: true });
  if (first) { first = false; } else { cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'remove', '--force', path.join(D, 'code')]); cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'remove', '--force', path.join(D, 'baseline')]); cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'prune']); fs.rmSync(D, { recursive: true, force: true }); }
  fs.mkdirSync(D, { recursive: true });
  const base = F.base; g(F.PROJECT, 'worktree', 'add', '-q', '-b', `aidev/${ID}-${Date.now()}`, path.join(D, 'code'), base);
  w(path.join(D, 'code/tests/api/x.spec.js'), "// new test\ntest('x works', () => {});\n");
  const st = { schema: 1, id: ID, title: 'gate fixture', mode: 'light', noUi: true, stage, approvals: [], log: [], baseSha: base, branch: 'aidev/' + ID, project: { head: base, branch: 'main' }, ports: { task: { app: 25001, backend: 25002, db: 25003 }, baseline: { app: 25004, backend: 25005, db: 25006 } }, preflightRequired: true, ...opts };
  fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st)); w(path.join(F.ROOT, '.aidev/active'), ID + '\n');
  const fileSha = core.sha(fs.readFileSync(path.join(D, 'code/tests/api/x.spec.js')));
  const set = { frozenAt: 'x', baseSha: base, files: [{ path: 'api/x.spec.js', sha256: fileSha }], specFiles: ['api/x.spec.js'], expectations: [{ file: 'api/x.spec.js', kind: 'behavior', reason: 'new behaviour' }] };
  set.hash = core.sha(`api/x.spec.js\0${fileSha}`); fs.writeFileSync(path.join(D, 'testset.json'), JSON.stringify(set));
  st.controls = core.controlsManifest().hash; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st));
  return st;
}
const cli = (...a) => { const r = cp.spawnSync(process.execPath, [path.join(fx.REAL, 'scripts/aidev.js'), ...a], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: `${fx.NODE22}:/usr/bin:/bin`, AIDEV_ROOT: F.ROOT } }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const state = () => JSON.parse(fs.readFileSync(path.join(D, 'state.json'), 'utf8'));
const ev = (f) => JSON.parse(fs.readFileSync(path.join(D, 'evidence', f), 'utf8'));
const calls = () => { try { return fs.readFileSync(path.join(STUB, 'calls.log'), 'utf8'); } catch (e) { return ''; } };

// =================================================================== baseline-verify wiring
test('baseline-verify: an infrastructure failure is classified, is NOT a tester problem, and the same one twice stops the task automatically', () => {
  reset('baseline'); stub('baseline', 'json', result([T('failed', 'Error: connect ECONNREFUSED 127.0.0.1:25005')], 'failed')); stub('baseline', 'rc', 1);
  const r1 = cli('baseline-verify'); assert.strictEqual(r1.code, 1); assert.match(r1.out, /baseline: inconclusive/); assert.match(r1.out, /failure class: infrastructure \(connection_refused\), occurrence 1 of 2/); assert.match(r1.out, /do not reopen tests/);
  assert.strictEqual(ev('baseline.json').failureClass.class, 'infrastructure'); assert.strictEqual(state().blocked || null, null);
  const r2 = cli('baseline-verify'); assert.match(r2.out, /STOPPED AUTOMATICALLY/); assert.strictEqual(state().blocked.auto, true); assert.strictEqual(state().infra.failures.length, 2);
  const r3 = cli('baseline-verify'); assert.strictEqual(r3.code, 1); assert.match(r3.out, /task is blocked/); assert.strictEqual(calls().split('\n').filter((l) => l.startsWith('baseline')).length, 2, 'the third attempt did not even run the tests');
  const unb = cli('unblock'); assert.notStrictEqual(unb.code, 0, 'an agent cannot clear an automatic stop (no TTY)'); assert.ok(state().blocked);
});
test('baseline-verify: a rejected baseline is a TEST problem (needs 3 identical rounds to stop), and a good run resets the count', () => {
  reset('baseline'); stub('baseline', 'json', result([T('passed')], 'passed')); stub('baseline', 'rc', 0);
  const r1 = cli('baseline-verify'); assert.match(r1.out, /baseline: rejected/); assert.match(r1.out, /failure class: test \(baseline_rejected\), occurrence 1 of 3/); assert.match(r1.out, /tester/);
  cli('baseline-verify'); assert.strictEqual(state().blocked || null, null, 'two rounds do not stop a test problem'); assert.strictEqual(state().infra.failures.length, 0, 'not counted as infrastructure');
  const r3 = cli('baseline-verify'); assert.match(r3.out, /STOPPED AUTOMATICALLY/); assert.strictEqual(state().blocked.infra, false);
  reset('baseline'); stub('baseline', 'json', result([T('passed')], 'passed')); cli('baseline-verify'); assert.strictEqual(state().rounds.baseline.n, 1);
  stub('baseline', 'json', result([T('failed', ASSERT)], 'failed')); stub('baseline', 'rc', 1);
  const ok = cli('baseline-verify'); assert.strictEqual(ok.code, 0, ok.out); assert.match(ok.out, /red_for_expected_reason/); assert.strictEqual(state().rounds.baseline, undefined, 'success resets the failure streak');
});
test('baseline-verify: the real failure (an assertion about the missing behaviour) is accepted and never classified as infrastructure', () => {
  reset('baseline'); stub('baseline', 'json', result([T('failed', ASSERT)], 'failed')); stub('baseline', 'rc', 1);
  const r = cli('baseline-verify'); assert.strictEqual(r.code, 0, r.out); assert.doesNotMatch(r.out, /failure class/); assert.strictEqual((state().infra || { failures: [] }).failures.length, 0);
});

// =================================================================== verify wiring (security baseline, classification, budget)
function okResults() { stub('new', 'json', result([T('passed')], 'passed')); stub('all', 'json', result([T('passed')], 'passed')); }
function baselineFile(complete = true, commit = F.base) { fs.mkdirSync(path.join(D, 'evidence'), { recursive: true }); fs.writeFileSync(path.join(D, 'evidence/security-baseline.json'), JSON.stringify({ commit, complete, manifests: [], advisories: [] })); }
test('verify: pre-existing advisories pass as DEBT (the task gets the baseline file, is reported NOT clean); the gate item stays mandatory', () => {
  reset('verify'); okResults(); baselineFile(true); stub('security', 'out', 'AUDIT_SUMMARY ran=2 skipped=0\nAUDIT_DEBT new=0 preexisting=3\n');
  const r = cli('verify'); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /VERIFY PASSED/);
  assert.match(calls(), /security baseline_env=.*security-baseline\.json/, 'security-check.sh was given the advisory baseline');
  const c = ev('verify.json').checks.security; assert.strictEqual(c.status, 'passed'); assert.strictEqual(c.debt.preExisting, 3); assert.match(c.detail, /NOT security-clean and NOT release-ready/);
  const gate = cli('gate', '--json'); const item = JSON.parse(gate.out.slice(gate.out.indexOf('{'))).items.find((i) => i.name === 'security'); assert.strictEqual(item.mandatory, true);
});
test('verify: an incomplete baseline is never used (every old advisory would look new): the strict audit runs instead', () => {
  reset('verify'); okResults(); baselineFile(false); stub('security', 'out', 'AUDIT_SUMMARY ran=2 skipped=0\n');
  cli('verify'); assert.match(calls(), /security baseline_env=none/); assert.strictEqual(ev('verify.json').checks.security.debt, null);
  reset('verify'); okResults(); baselineFile(true, 'a-different-commit'); stub('security', 'out', 'AUDIT_SUMMARY ran=2 skipped=0\n');
  cli('verify'); assert.match(calls(), /security baseline_env=none/, 'a baseline of another commit is not trusted');
});
test('verify: a NEW high/critical advisory FAILS the task, is classified as security, is not waivable and not an infrastructure retry', () => {
  reset('verify'); okResults(); baselineFile(true); stub('security', 'out', '! NEW critical advisory introduced by this task (REAL FINDING, not a skip): evil-pkg GHSA-aaaa-bbbb-cccc in backend\nAUDIT_SUMMARY ran=2 skipped=0\nAUDIT_DEBT new=1 preexisting=0\n'); stub('security', 'rc', 1);
  const r = cli('verify'); assert.strictEqual(r.code, 1); assert.match(r.out, /security: failed/); assert.match(r.out, /VERIFY FAILED: security=failed/); assert.match(r.out, /failure class: security/); assert.match(r.out, /never waived|the human/);
  assert.strictEqual(ev('verify.json').checks.security.failureClass.class, 'security'); assert.strictEqual(state().infra.failures.length, 0);
  const waive = cp.spawnSync(process.execPath, [path.join(fx.REAL, 'scripts/aidev.js'), 'waive', 'security-audit', 'a long enough reason to try'], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: `${fx.NODE22}:/usr/bin:/bin`, AIDEV_ROOT: F.ROOT } });
  assert.notStrictEqual(waive.status, 0, 'no TTY and a real finding: nothing is waived'); assert.strictEqual(ev('verify.json').checks.security.status, 'failed');
});
test('verify: a skipped audit stays "skipped" (never passed) and a secret still fails in task mode', () => {
  reset('verify'); okResults(); baselineFile(true); stub('security', 'out', 'AUDIT_SUMMARY ran=0 skipped=2\nAUDIT_DEBT new=0 preexisting=0\n');
  const r = cli('verify'); assert.strictEqual(r.code, 1); assert.strictEqual(ev('verify.json').checks.security.status, 'skipped');
  stub('security', 'out', '! possible secret in leak.js\nAUDIT_SUMMARY ran=2 skipped=0\n'); stub('security', 'rc', 1); cli('verify'); assert.strictEqual(ev('verify.json').checks.security.status, 'failed'); assert.strictEqual(ev('verify.json').checks.security.failureClass.code, 'secret');
});
test('verify: a regression run that dies on ECONNREFUSED is classified infrastructure and the second identical failure stops the task', () => {
  reset('verify'); okResults(); baselineFile(true); stub('security', 'out', 'AUDIT_SUMMARY ran=2 skipped=0\n'); stub('all', 'say', 'Error: connect ECONNREFUSED 127.0.0.1:25002\n'); stub('all', 'rc', 1); stub('all', 'json', result([T('failed', 'connect ECONNREFUSED 127.0.0.1:25002')], 'failed'));
  const r1 = cli('verify'); assert.strictEqual(r1.code, 1); assert.match(r1.out, /failure class: infrastructure \(connection_refused\), occurrence 1 of 2/); assert.match(r1.out, /preflight/);
  const r2 = cli('verify'); assert.match(r2.out, /STOPPED AUTOMATICALLY/); assert.ok(state().blocked.auto);
  const r3 = cli('verify'); assert.strictEqual(r3.code, 1); assert.match(r3.out, /task is blocked/);
});
test('verify: an application failure (assertion) goes to the developer and needs three identical rounds to stop', () => {
  reset('verify'); okResults(); baselineFile(true); stub('security', 'out', 'AUDIT_SUMMARY ran=2 skipped=0\n'); stub('all', 'say', ASSERT + '\n'); stub('all', 'rc', 1); stub('all', 'json', result([T('failed', ASSERT)], 'failed'));
  const r1 = cli('verify'); assert.match(r1.out, /failure class: application \((server_error|assertion)\)/); assert.match(r1.out, /developer/);
  cli('verify'); assert.strictEqual(state().blocked || null, null); const r3 = cli('verify'); assert.match(r3.out, /STOPPED AUTOMATICALLY/);
});

// =================================================================== no tester before the preflight
test('hook: the tester cannot write tests in the preflight stage (only after the preflight passed and the stage moved on)', () => {
  const st = reset('preflight'); const spec = path.join(D, 'code/tests/api/y.spec.js');
  const call = (agent) => hook.decideWrite({ agent_type: agent, tool_input: { file_path: spec }, cwd: F.ROOT }, core.activeState());
  const d = call('aidev:tester'); assert.ok(d && d.decision === 'deny', 'denied'); assert.match(d.reason, /tests can only change in the tests stage \(stage is preflight\)/);
  const raw = JSON.parse(fs.readFileSync(path.join(D, 'state.json'), 'utf8')); raw.stage = 'tests'; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(raw));
  assert.strictEqual(call('aidev:tester'), null, 'allowed in the tests stage'); assert.ok(st);
});
test('advance: preflight -> tests is impossible without a passing, current preflight (also not by editing the stage)', () => {
  reset('preflight'); const a = cli('advance'); assert.strictEqual(a.code, 1); assert.match(a.out, /preflight has not passed \(not run\)/); assert.strictEqual(state().stage, 'preflight');
  fs.mkdirSync(path.join(D, 'evidence'), { recursive: true }); fs.writeFileSync(path.join(D, 'evidence/preflight.json'), JSON.stringify({ status: 'passed', fingerprint: 'forged' }));
  const b = cli('advance'); assert.strictEqual(b.code, 1); assert.match(b.out, /configuration changed since the preflight passed/); assert.strictEqual(state().stage, 'preflight');
  const gate = core.evaluateGate({ ...state() }); const item = gate.items.find((i) => i.name === 'infrastructure_preflight'); assert.ok(item && item.mandatory && item.status === 'failed', 'a forged evidence file does not satisfy the gate item either: ' + JSON.stringify(item));
});
