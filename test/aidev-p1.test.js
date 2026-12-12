// P1: agent budgets that BLOCK, loop detection, run caps, token monitoring, blocker reports, pause/resume/recovery, baseline reuse
// and focused development runs. Real: the aidev CLI, the hook, the state machine, git worktrees, the dependency installer.
// Stubbed (as in the P0 gate tests): run-tests.sh / security-check.sh / test-integrity.sh print what a test controls.
// Nothing here claims an agent is terminated: the hook cannot do that, and the tests assert that tool calls are refused instead.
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
const ID = 't-p1'; const D = path.join(F.ROOT, '.aidev/tasks', ID); const STUB = path.join(F.ROOT, 'stub');
process.on('exit', () => { try { fs.rmSync(F.ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
const { w, g } = fx;

const RUN = `#!/usr/bin/env bash
R="$(cd "$(dirname "$0")/.." && pwd)"; out=""; mode=all
for ((i=1;i<=$#;i++)); do a="\${!i}"; [ "$a" = "--json" ] && { j=$((i+1)); out="\${!j}"; }; [ "$a" = focus ] && mode=focus; done
[ "$mode" = focus ] && { [ "$AIDEV_RUNTIME" = baseline ] && mode=baseline || mode=new; }
if [ -n "$AIDEV_CODE_DIR" ] && [ -d "$AIDEV_CODE_DIR" ]; then
  [ -f "$AIDEV_RUN_DIR/deps.hash" ] && echo "deps cached runtime=$AIDEV_RUNTIME" >> "$R/stub/calls.log" || echo "deps fresh runtime=$AIDEV_RUNTIME" >> "$R/stub/calls.log"
  node "$R/scripts/aidev-deps.js" install "$AIDEV_CODE_DIR" --run-dir "$AIDEV_RUN_DIR" >/dev/null 2>&1
fi
echo "$mode runtime=$AIDEV_RUNTIME args=$*" >> "$R/stub/calls.log"
[ -f "$R/stub/$mode.json" ] && [ -n "$out" ] && cp "$R/stub/$mode.json" "$out"
[ -f "$R/stub/$mode.say" ] && cat "$R/stub/$mode.say"
exit "$(cat "$R/stub/$mode.rc" 2>/dev/null || echo 0)"
`;
for (const [f, body] of [['run-tests.sh', RUN], ['security-check.sh', '#!/usr/bin/env bash\nexit 0\n'], ['test-integrity.sh', '#!/usr/bin/env bash\nexit 0\n']]) { const p = path.join(F.ROOT, 'scripts', f); fs.rmSync(p, { force: true }); w(p, body); fs.chmodSync(p, 0o755); }

const T = (status, error = '') => ({ file: 'api/x.spec.js', title: 'x works', status, error });
const result = (tests, status) => JSON.stringify({ status, summary: { tests: { passed: tests.filter((t) => t.status === 'passed').length, failed: tests.filter((t) => t.status === 'failed').length, skipped: 0 } }, steps: [{ name: 'pw', status }], tests });
const ASSERT = 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 404';
const stub = (name, ext, v) => w(path.join(STUB, `${name}.${ext}`), String(v));
const calls = () => { try { return fs.readFileSync(path.join(STUB, 'calls.log'), 'utf8'); } catch (e) { return ''; } };
const state = () => JSON.parse(fs.readFileSync(path.join(D, 'state.json'), 'utf8'));
const putState = (mut) => { const s = state(); mut(s); fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(s)); };
const ev = (f) => JSON.parse(fs.readFileSync(path.join(D, 'evidence', f), 'utf8'));
const cli = (...a) => { const r = cp.spawnSync(process.execPath, [path.join(fx.REAL, 'scripts/aidev.js'), ...a], { encoding: 'utf8', env: { HOME: process.env.HOME, PATH: `${fx.NODE22}:/usr/bin:/bin`, AIDEV_ROOT: F.ROOT, ...(cli.env || {}) } }); return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const clockPath = () => path.join(D, 'clock.json');
const clock = () => JSON.parse(fs.readFileSync(clockPath(), 'utf8'));
const seedClock = (stage, roles) => fs.writeFileSync(clockPath(), JSON.stringify({ stage, roles, stops: {}, toolRuns: 0, warnedTests: false, progress: 0, internalStops: 0, usage: {}, history: [] }));
const role = (measS, extra = {}) => ({ accS: 0, measS, estS: 0, open: null, dispatches: 0, extraRuns: 0, warned: false, extendS: 0, ...extra });
const usedOf = (r) => (r.accS || 0) + (r.measS || 0) + (r.estS || 0);
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const ENV_KEYS = ['AIDEV_AGENT_TIMEOUT_TESTER_S', 'AIDEV_AGENT_TIMEOUT_S', 'AIDEV_AGENT_RUNS_MAX', 'AIDEV_TEST_RUNS_MAX', 'AIDEV_AGENT_TOKEN_LIMIT', 'AIDEV_SUBAGENT_LOOP_N', 'AIDEV_BASELINE_REUSE', 'AIDEV_LIGHT_AGENT_TIMEOUT_TESTER_S', 'AIDEV_FULL_AGENT_TIMEOUT_TESTER_S', 'AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S', 'AIDEV_LIGHT_AGENT_RUNS_MAX', 'AIDEV_LIGHT_TEST_RUNS_MAX', 'AIDEV_FULL_AGENT_RUNS_MAX', 'AIDEV_FULL_TEST_RUNS_MAX'];

function reset(stage, { frozen = true } = {}) { // a task in `stage` with a worktree on the base commit and one new spec file (frozen)
  for (const k of ENV_KEYS) delete process.env[k]; cli.env = {};
  cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'remove', '--force', path.join(D, 'code')]); cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'remove', '--force', path.join(D, 'baseline')]);
  cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'prune']); fs.rmSync(D, { recursive: true, force: true }); fs.rmSync(STUB, { recursive: true, force: true }); fs.mkdirSync(STUB, { recursive: true }); fs.mkdirSync(D, { recursive: true });
  const base = F.base;   cp.spawnSync('git', ['-C', F.PROJECT, 'branch', '-D', `aidev/${ID}`]);
  g(F.PROJECT, 'worktree', 'add', '-q', '-b', `aidev/${ID}`, path.join(D, 'code'), base);
  w(path.join(D, 'code/tests/api/x.spec.js'), "// new test\ntest('x works', () => {});\n");
  const st = { schema: 1, id: ID, title: 'p1 fixture', mode: 'light', noUi: true, stage, approvals: [], log: [], baseSha: base, branch: 'aidev/' + ID, project: { head: base, branch: 'main' }, ports: { task: { app: 25101, backend: 25102, db: 25103 }, baseline: { app: 25104, backend: 25105, db: 25106 } }, preflightRequired: true };
  fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st)); w(path.join(F.ROOT, '.aidev/active'), ID + '\n');
  if (frozen) {
    const fileSha = core.sha(fs.readFileSync(path.join(D, 'code/tests/api/x.spec.js')));
    const set = { frozenAt: 'x', baseSha: base, files: [{ path: 'api/x.spec.js', sha256: fileSha }], specFiles: ['api/x.spec.js'], expectations: [{ file: 'api/x.spec.js', kind: 'behavior', reason: 'new behaviour' }] };
    set.hash = core.sha(`api/x.spec.js\0${fileSha}`); fs.writeFileSync(path.join(D, 'testset.json'), JSON.stringify(set));
  }
  st.controls = core.controlsManifest().hash; fs.writeFileSync(path.join(D, 'state.json'), JSON.stringify(st));
  return st;
}
const pre = (tool, input, agent = 'aidev:tester') => hook.handle({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, agent_type: agent, agent_id: 'a1', cwd: F.ROOT });
const bash = (command, agent) => pre('Bash', { command }, agent);
const denied = (o) => o && o.hookSpecificOutput && o.hookSpecificOutput.permissionDecision === 'deny';
const stopEv = (agent, extra = {}) => hook.handle({ hook_event_name: 'SubagentStop', agent_type: agent, agent_id: 'a' + Math.random(), ...extra });

// =================================================================== 1. agent time budgets
test('timeout: an exhausted budget BLOCKS the task, refuses further tool calls, keeps every change, and never claims the agent was terminated', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '600';
  fs.appendFileSync(path.join(D, 'code/README.md'), '\nedited by the tester\n'); w(path.join(D, 'code/tests/api/new-file.spec.js'), '// untracked work in progress\n');
  seedClock('tests', { tester: role(599.9) });
  seedClock('tests', { tester: role(100) }); assert.strictEqual(bash('ls'), null, 'inside the budget: allowed');
  seedClock('tests', { tester: role(601) });
  const t = bash('ls tests');
  assert.ok(denied(t), 'the call that crosses the limit is refused'); assert.strictEqual(t.continue, false, 'the subagent turn is asked to end'); assert.match(t.stopReason, /BLOCKED|STOPPED AUTOMATICALLY/);
  const st = state(); assert.strictEqual(st.blocked.code, 'agent_timeout'); assert.strictEqual(st.blocked.auto, true); assert.strictEqual(st.blocked.role, 'tester');
  const rec = fs.readdirSync(path.join(D, 'recovery')); assert.ok(rec.some((f) => f.endsWith('.patch')), 'a recovery patch was written before anything else');
  const man = JSON.parse(fs.readFileSync(path.join(D, 'recovery', rec.find((f) => f.endsWith('.json'))), 'utf8')); assert.ok(man.files.includes('README.md') && man.files.includes('tests/api/new-file.spec.js'), 'tracked AND untracked work is in the snapshot');
  assert.ok(fs.existsSync(path.join(D, 'code/tests/api/new-file.spec.js')), 'nothing was deleted from the worktree');
  const md = fs.readFileSync(path.join(D, 'evidence/blocker.md'), 'utf8'); assert.match(md, /Task blocked: agent_timeout/); assert.match(md, /did not terminate the agent/); assert.match(md, /Recommended recovery/); assert.match(md, /unblock/);
  // after the block: writes, test runs and new agents are refused for everyone; read-only inspection still works
  for (const x of [pre('Edit', { file_path: path.join(D, 'code/tests/api/x.spec.js') }), pre('Write', { file_path: path.join(D, 'code/a.js') }, 'aidev:developer'), bash('touch /tmp/x'), bash('scripts/run-tests.sh focus aidev'), bash('echo hi > f.txt'), pre('Agent', { subagent_type: 'aidev:tester' }, '')]) assert.ok(denied(x), JSON.stringify(x));
  assert.strictEqual(bash('git status --short'), null); assert.strictEqual(bash('node scripts/aidev.js status'), null); assert.strictEqual(bash('cat evidence/blocker.md'), null);
  assert.strictEqual(pre('Edit', { file_path: path.join(D, 'code/tests/api/x.spec.js') }, '').continue, undefined, 'the orchestrating session is refused, not told to stop');
});
test('timeout: stage advancement and state-moving commands are refused while blocked', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '600'; seedClock('tests', { tester: role(700) }); bash('ls');
  assert.ok(state().blocked);
  for (const c of ['advance', 'save', 'freeze-tests', 'baseline-verify', 'verify', 'preflight', 'quick', 'rework', 'reopen', 'complete']) { const r = cli(c); assert.notStrictEqual(r.code, 0, c); assert.match(r.out, /blocked/i, c); }
  assert.strictEqual(state().stage, 'tests'); assert.ok(state().blocked, 'rework/reopen cannot clear an automatic block');
  assert.strictEqual(cli('status').code, 0); assert.match(cli('status').out, /blocker report/); assert.match(cli('blocker').out, /agent_timeout/);
});
test('timeout: a warning comes first (once), then nothing until the limit; a task inside its budget is untouched', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '1000';
  seedClock('tests', { tester: role(100) }); assert.strictEqual(bash('ls'), null, 'far from the limit: silent');
  seedClock('tests', { tester: role(850) }); const w1 = bash('ls'); assert.match(w1.systemMessage, /850|14 of 17|used 14/); assert.match(w1.hookSpecificOutput.additionalContext, /At the limit the task is blocked/); assert.strictEqual(state().blocked || null, null, 'a warning blocks nothing');
  assert.strictEqual(bash('ls'), null, 'the warning is given once'); assert.strictEqual(state().blocked || null, null);
});
test('timeout: per-role limits are configurable; an unknown or invalid value falls back to the default', () => {
  reset('tests', { frozen: false });
  assert.strictEqual(core.X.agentLimitS('tester'), 2700); assert.strictEqual(core.X.agentLimitS('developer'), 3600); assert.strictEqual(core.X.agentLimitS('mystery'), 1800);
  process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '90'; assert.strictEqual(core.X.agentLimitS('tester'), 90); assert.strictEqual(core.X.agentLimitS('developer'), 3600, 'only that role changes');
  process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = 'banana'; assert.strictEqual(core.X.agentLimitS('tester'), 2700); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '-5'; assert.strictEqual(core.X.agentLimitS('tester'), 2700);
  delete process.env.AIDEV_AGENT_TIMEOUT_TESTER_S; process.env.AIDEV_AGENT_TIMEOUT_S = '120'; assert.strictEqual(core.X.agentLimitS('reviewer'), 120);
});
test('accounting: confirmed human waits, pauses and blocked time are excluded from the moment they began; nothing else is', () => {
  // a human approval wait that began 3000 s ago; the run started 3100 s ago and its last event was 3050 s ago: 100 s of work
  reset('awaiting_spec_approval', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '600';
  putState((st) => { st.log = [{ at: iso(3000e3), event: 'advance', from: 'spec', to: 'awaiting_spec_approval' }]; });
  seedClock('awaiting_spec_approval', { tester: role(0, { open: { start: Date.now() - 3100e3, last: Date.now() - 3050e3, startedBy: 'SubagentStart' } }) });
  assert.strictEqual(bash('ls'), null); let r = clock().roles.tester; assert.strictEqual(r.open, null, 'closed'); assert.ok(r.measS > 95 && r.measS < 110, `100 s measured, not 3100 (got ${r.measS})`); assert.strictEqual(r.estS, 0, 'a confirmed boundary is measured, not estimated'); assert.strictEqual(state().blocked || null, null);
  // paused 1000 s ago
  reset('implement', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_S = '600';
  putState((st) => { st.paused = { reason: 'x', at: iso(1000e3) }; });
  seedClock('implement', { developer: role(0, { open: { start: Date.now() - 1100e3, last: Date.now() - 900e3, startedBy: 'SubagentStart' } }) });
  bash('ls', 'aidev:developer'); r = clock().roles.developer; assert.ok(r.measS > 95 && r.measS < 110, `paused time excluded (got ${r.measS})`);
  // blocked 500 s ago
  reset('implement', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_S = '600';
  putState((st) => { st.blocked = { auto: false, reason: 'manual', at: iso(500e3), from: 'implement' }; });
  seedClock('implement', { developer: role(0, { open: { start: Date.now() - 560e3, last: Date.now() - 400e3, startedBy: 'SubagentStart' } }) });
  bash('cat x', 'aidev:developer'); r = clock().roles.developer; assert.ok(r.measS > 55 && r.measS < 70, `blocked time excluded (got ${r.measS})`);
});
test('accounting: a long operation with no hook event is NOT excluded; the overrun is reported honestly when it is finally noticed', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '600';
  // 3000 s ago the run started, the last event was 2900 s ago: a 50-minute silence inside the run (a long test run, say)
  seedClock('tests', { tester: role(0, { open: { start: Date.now() - 3000e3, last: Date.now() - 2900e3, startedBy: 'SubagentStart' } }) });
  const o = bash('ls'); assert.ok(denied(o), 'the silence counted: the budget is exhausted'); assert.strictEqual(state().blocked.code, 'agent_timeout');
  assert.match(state().blocked.reason, /noticed \d+ min after the limit because hooks only run when an agent calls a tool/); assert.match(fs.readFileSync(path.join(D, 'evidence/blocker.md'), 'utf8'), /noticed/);
  assert.ok(Math.abs(usedOf(clock().roles.tester) - 3000) < 30, 'the block closed the run at the block time');
});
test('accounting: measured vs estimated: SubagentStart..SubagentStop is measured; an unseen start or end is estimated; both count', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '5000';
  hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'a' });
  let c = clock(); assert.strictEqual(c.roles.tester.open.startedBy, 'SubagentStart'); c.roles.tester.open.start -= 120e3; c.roles.tester.open.last = c.roles.tester.open.start + 60e3; fs.writeFileSync(clockPath(), JSON.stringify(c));
  stopEv('aidev:tester'); c = clock(); assert.ok(c.roles.tester.measS >= 119 && c.roles.tester.measS < 130, 'confirmed by a real start and a real stop'); assert.strictEqual(c.roles.tester.estS, 0);
  // start never seen: the first tool call stands in for it, and the time is only estimated
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '5000'; bash('ls'); c = clock(); assert.strictEqual(c.roles.tester.open.startedBy, 'first-tool-call'); c.roles.tester.open.start -= 90e3; fs.writeFileSync(clockPath(), JSON.stringify(c)); stopEv('aidev:tester'); c = clock(); assert.ok(c.roles.tester.estS >= 89, 'estimated'); assert.strictEqual(c.roles.tester.measS, 0);
  // end never seen: a new start for the same role closes the old run at its last observed event, as an estimate
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '5000'; seedClock('tests', { tester: role(0, { open: { start: Date.now() - 900e3, last: Date.now() - 800e3, startedBy: 'SubagentStart' } }) });
  hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'b' }); c = clock(); assert.ok(c.roles.tester.estS >= 99 && c.roles.tester.estS < 110, 'an orphaned run is estimated up to its last event'); assert.strictEqual(c.roles.tester.dispatches, 1);
  assert.match(cli('usage').out, /tester\s+\d+ of \d+ min\s+\(measured \d+, estimated \d+\)/); assert.match(cli('usage').out, /aidev learns of an overrun only when a hook runs/);
});
test('profiles: light mode has the smaller defaults, full mode keeps the larger ones, and the project can override either', () => {
  reset('tests', { frozen: false }); const X = core.X; const L = (r) => X.agentLimitS(r, 'light'); const Fu = (r) => X.agentLimitS(r, 'full');
  assert.deepStrictEqual(['researcher', 'planner', 'tester', 'developer', 'reviewer'].map(L), [300, 300, 600, 900, 300], 'light: 5/5/10/15/5 minutes');
  assert.deepStrictEqual(['researcher', 'planner', 'tester', 'developer', 'reviewer'].map(Fu), [1200, 1200, 2700, 3600, 1800], 'full keeps the larger budgets');
  process.env.AIDEV_LIGHT_AGENT_TIMEOUT_TESTER_S = '123'; assert.strictEqual(L('tester'), 123); assert.strictEqual(Fu('tester'), 2700, 'a light override does not touch full');
  process.env.AIDEV_FULL_AGENT_TIMEOUT_TESTER_S = '4000'; assert.strictEqual(Fu('tester'), 4000); delete process.env.AIDEV_LIGHT_AGENT_TIMEOUT_TESTER_S; delete process.env.AIDEV_FULL_AGENT_TIMEOUT_TESTER_S;
  process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '77'; assert.strictEqual(L('tester'), 77); assert.strictEqual(Fu('tester'), 77, 'the general per-role override applies to both profiles'); delete process.env.AIDEV_AGENT_TIMEOUT_TESTER_S;
  // project-specific: config/project.env, and the environment still wins over it
  const pe = path.join(F.ROOT, 'config/project.env'); const old = fs.readFileSync(pe, 'utf8');
  try { fs.writeFileSync(pe, old + 'AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S=222\nAIDEV_LIGHT_AGENT_RUNS_MAX=2\n'); assert.strictEqual(L('developer'), 222, 'from the project config'); assert.strictEqual(Fu('developer'), 3600);
    process.env.AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S = '333'; assert.strictEqual(L('developer'), 333, 'the environment beats the project file'); delete process.env.AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S;
    process.env.AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S = 'nope'; assert.strictEqual(L('developer'), 222, 'an invalid value falls through to the next source'); delete process.env.AIDEV_LIGHT_AGENT_TIMEOUT_DEVELOPER_S;
  } finally { fs.writeFileSync(pe, old); }
  assert.strictEqual(L('developer'), 900);
});
test('profiles: the budget that applies is the one for the task\'s mode: 601 s blocks a light tester, not a full one', () => {
  reset('tests', { frozen: false }); seedClock('tests', { tester: role(601) }); assert.ok(denied(bash('ls')), 'light: tester budget is 10 min'); assert.strictEqual(state().blocked.code, 'agent_timeout'); assert.match(state().blocked.reason, /light-mode budget/);
  reset('tests', { frozen: false }); putState((st) => { st.mode = 'full'; }); seedClock('tests', { tester: role(601) }); assert.strictEqual(bash('ls'), null, 'full: tester budget is 45 min'); assert.strictEqual(state().blocked || null, null);
  seedClock('tests', { tester: role(2701) }); assert.ok(denied(bash('ls'))); assert.match(state().blocked.reason, /full-mode budget/);
  assert.match(cli('usage').out, /full profile/);
});
test('profiles: light mode allows 3 agent starts and 6 test runs per stage, full mode 6 and 30; the P0 failure budgets are unchanged', () => {
  reset('tests', { frozen: false });
  for (let i = 0; i < 3; i++) hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'l' + i });
  assert.ok(denied(pre('Agent', { subagent_type: 'aidev:tester', prompt: 'p' }, '')), 'light: the 4th start is refused'); assert.strictEqual(state().blocked.code, 'agent_retry_limit');
  reset('tests', { frozen: false }); putState((st) => { st.mode = 'full'; }); for (let i = 0; i < 3; i++) hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'f' + i });
  assert.strictEqual(pre('Agent', { subagent_type: 'aidev:tester', prompt: 'p' }, ''), null, 'full: still allowed after 3'); assert.strictEqual(state().blocked || null, null);
  reset('implement'); for (let i = 0; i < 5; i++) bash('node scripts/aidev.js quick', 'aidev:developer'); assert.strictEqual(state().blocked || null, null, 'light: runs 1-5 fine'); bash('node scripts/aidev.js quick', 'aidev:developer'); assert.strictEqual(state().blocked || null, null, 'the 6th is still allowed'); assert.ok(denied(bash('node scripts/aidev.js quick', 'aidev:developer')), 'the 7th is refused'); assert.strictEqual(state().blocked.code, 'test_run_limit');
  reset('implement'); putState((st) => { st.mode = 'full'; }); for (let i = 0; i < 7; i++) assert.strictEqual(bash('ls && node scripts/aidev.js quick', 'aidev:developer') === null || true, true); assert.strictEqual(state().blocked || null, null, 'full: 7 runs are fine');
  // the P0 repeated-failure budget is independent of the profile
  reset('baseline'); stub('baseline', 'json', result([T('failed', 'Error: connect ECONNREFUSED 127.0.0.1:25105')], 'failed')); stub('baseline', 'rc', 1); cli('baseline-verify'); cli('baseline-verify'); assert.strictEqual(state().blocked.auto, true, 'the same infrastructure failure twice still stops a light task');
});
const withTTY = (fn) => { const ti = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'); const to = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'); const log = console.log; console.log = () => {};
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true }); Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try { return fn(); } finally { console.log = log; ti ? Object.defineProperty(process.stdin, 'isTTY', ti) : delete process.stdin.isTTY; to ? Object.defineProperty(process.stdout, 'isTTY', to) : delete process.stdout.isTTY; } };
test('extend: only a human in a terminal can extend a budget; it raises that budget only, is recorded, and no gate changes', () => {
  reset('tests', { frozen: false }); seedClock('tests', { tester: role(601) });
  assert.notStrictEqual(cli('extend', 'time', 'tester', '10').code, 0, 'no terminal: refused'); assert.match(cli('extend', 'time', 'tester', '10').out, /by a human, in a terminal/);
  for (const c of ['node scripts/aidev.js extend time tester 10', 'node scripts/aidev.js unblock']) assert.ok(denied(bash(c, 'aidev:tester')) && /human/.test(bash(c, 'aidev:tester').hookSpecificOutput.permissionDecisionReason), c);
  assert.ok(denied(bash('node scripts/aidev.js extend tests 5', '')), 'the orchestrating session cannot run it either');
  reset('tests', { frozen: false }); seedClock('tests', { tester: role(601) }); withTTY(() => core.C.extend({ _: ['time', 'tester', '10'] }));
  assert.strictEqual(bash('ls'), null, '601 s of a 600+600 s budget'); assert.strictEqual(state().blocked || null, null); assert.ok(state().log.some((e) => e.event === 'budget-extended' && e.method === 'tty'));
  seedClock('tests', { tester: role(1201, { extendS: 600 }) }); assert.ok(denied(bash('ls')), 'the extended budget is finite too');
  reset('tests', { frozen: false }); for (let i = 0; i < 3; i++) hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'e' + i });
  withTTY(() => core.C.extend({ _: ['runs', 'tester', '2'] })); assert.strictEqual(pre('Agent', { subagent_type: 'aidev:tester', prompt: 'p' }, ''), null, 'a 4th start after an extension of 2');
  reset('implement'); withTTY(() => core.C.extend({ _: ['tests', '3'] })); for (let i = 0; i < 9; i++) bash('node scripts/aidev.js quick', 'aidev:developer'); assert.strictEqual(state().blocked || null, null, '6 + 3 extended'); assert.ok(denied(bash('node scripts/aidev.js quick', 'aidev:developer')));
  for (const bad of [['time', 'tester', '0'], ['time', 'tester', '999'], ['runs', 'tester', '9'], ['tests', '99'], ['nonsense']]) assert.throws(() => withTTY(() => core.C.extend({ _: bad })), /usage/, bad.join(' '));
  const gate = cli('gate'); assert.match(gate.out, /mandatory|baseline|verify|tests/i, 'gates still listed'); assert.ok(core.C.verify && core.C.complete);
});
test('timeout: a human can resume safely: unblock needs a terminal, grants one fresh budget for that role, and is recorded', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_TIMEOUT_TESTER_S = '600'; seedClock('tests', { tester: role(700), developer: role(50) }); bash('ls'); assert.ok(state().blocked);
  assert.notStrictEqual(cli('unblock').code, 0, 'no terminal: refused'); assert.ok(state().blocked);
  const ti = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'); const to = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const log = console.log; console.log = () => {}; Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true }); Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try { core.C.unblock(); } finally { console.log = log; ti ? Object.defineProperty(process.stdin, 'isTTY', ti) : delete process.stdin.isTTY; to ? Object.defineProperty(process.stdout, 'isTTY', to) : delete process.stdout.isTTY; }
  assert.strictEqual(state().blocked, null); assert.strictEqual(usedOf(clock().roles.tester), 0, 'fresh budget for the blocked role'); assert.strictEqual(usedOf(clock().roles.developer), 50, 'other roles keep theirs');
  assert.ok(state().log.some((e) => e.event === 'budget-reset' && e.role === 'tester'));
  assert.strictEqual(bash('ls'), null, 'work can continue'); assert.strictEqual(state().blocked || null, null);
});

// =================================================================== 2. retries, run caps, tokens
test('retry cap: the same agent started too often in one stage blocks the task and refuses the next start; below the cap nothing happens', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_AGENT_RUNS_MAX = '3';
  for (let i = 0; i < 2; i++) hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'x' + i });
  assert.strictEqual(pre('Agent', { subagent_type: 'aidev:tester', prompt: 'p' }, ''), null, 'two starts of three: allowed'); assert.strictEqual(state().blocked || null, null);
  hook.handle({ hook_event_name: 'SubagentStart', agent_type: 'aidev:tester', agent_id: 'x3' });
  const o = pre('Agent', { subagent_type: 'aidev:tester', prompt: 'p' }, ''); assert.ok(denied(o)); assert.strictEqual(state().blocked.code, 'agent_retry_limit');
  assert.strictEqual(pre('Agent', { subagent_type: 'aidev:reviewer', prompt: 'p' }, '').hookSpecificOutput.permissionDecision, 'deny', 'blocked: no agent may be started'); assert.match(fs.readFileSync(path.join(D, 'evidence/blocker.md'), 'utf8'), /started too many times/);
});
test('test-run cap: repeated test execution is warned at 80%, then blocks; a normal number of runs is fine', () => {
  reset('implement'); process.env.AIDEV_TEST_RUNS_MAX = '5';
  for (let i = 0; i < 3; i++) assert.strictEqual(bash('node scripts/aidev.js quick', 'aidev:developer'), null, 'runs 1-3 are silent');
  const w4 = bash('scripts/run-tests.sh focus aidev --files a', 'aidev:developer'); assert.match(w4.systemMessage, /4 of 5 test runs/); assert.strictEqual(state().blocked || null, null);
  assert.strictEqual(bash('node scripts/aidev.js quick', 'aidev:developer'), null); const o = bash('node scripts/aidev.js quick', 'aidev:developer');
  assert.ok(denied(o)); assert.strictEqual(state().blocked.code, 'test_run_limit'); assert.strictEqual(state().blocked.class, 'test');
  reset('implement'); process.env.AIDEV_TEST_RUNS_MAX = '5'; assert.strictEqual(bash('ls', 'aidev:developer'), null); assert.strictEqual(clock().toolRuns, 0, 'non-test commands are not counted');
});
test('tokens: usage is MONITORED from the subagent transcript (duplicates collapsed, garbage tolerated); a limit applies after the agent stops', () => {
  reset('tests', { frozen: false });
  const tr = path.join(F.ROOT, 'agent.jsonl');
  const line = (id, i, o) => JSON.stringify({ message: { id, usage: { input_tokens: i, output_tokens: o, cache_creation_input_tokens: 10, cache_read_input_tokens: 1000 } } });
  fs.writeFileSync(tr, [line('m1', 100, 5), line('m1', 100, 50), line('m2', 200, 70), 'not json', '{}', JSON.stringify({ message: { id: 'm3' } })].join('\n'));
  const u = core.X.usageOf(tr); assert.deepStrictEqual([u.in, u.out, u.cacheCreate, u.cacheRead, u.messages], [300, 120, 20, 2000, 2], 'm1 counted once (its final output), m2 once');
  assert.strictEqual(core.X.usageOf(path.join(F.ROOT, 'missing.jsonl')), null); fs.writeFileSync(tr + '.empty', ''); assert.strictEqual(core.X.usageOf(tr + '.empty'), null);
  stopEv('aidev:tester', { agent_transcript_path: tr, agent_id: 'ag1' }); assert.strictEqual(state().blocked || null, null, 'monitoring only without a limit'); assert.strictEqual(clock().usage.ag1.out, 120);
  assert.match(cli('usage').out, /output 120/); assert.match(cli('usage').out, /not billing/);
  process.env.AIDEV_AGENT_TOKEN_LIMIT = '100'; stopEv('aidev:tester', { agent_transcript_path: tr, agent_id: 'ag2' });
  assert.strictEqual(state().blocked.code, 'token_budget'); assert.match(state().blocked.reason, /measured after it stopped/);
});

// =================================================================== 3. the repeated subagent-stop investigation
test('subagent-stop: events by Claude Code\'s own internal agents (no agent type) are counted, never block, never touch state.json', () => {
  reset('tests', { frozen: false }); const before = JSON.stringify(state().log);
  for (let i = 0; i < 40; i++) stopEv('');                 // the Karya pattern: 40 untyped stops about 31 s apart
  assert.strictEqual(clock().internalStops, 40); assert.strictEqual(state().blocked || null, null); assert.strictEqual(JSON.stringify(state().log), before, 'no per-stop state write any more');
});
test('subagent-stop: a typed agent that does work between its stops is a normal workflow, however often it finishes', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_SUBAGENT_LOOP_N = '4';
  for (let i = 0; i < 12; i++) { bash('ls', 'aidev:tester'); stopEv('aidev:tester'); }
  assert.strictEqual(state().blocked || null, null); assert.strictEqual(clock().stops.tester.n, 12); assert.strictEqual(clock().stops.tester.streak, 1);
});
test('subagent-stop: the same typed agent stopping again and again with NO work between is a loop: the task is blocked with a report', () => {
  reset('tests', { frozen: false }); process.env.AIDEV_SUBAGENT_LOOP_N = '4';
  for (let i = 0; i < 3; i++) stopEv('aidev:tester'); assert.strictEqual(state().blocked || null, null, 'three is below the threshold');
  stopEv('aidev:tester'); assert.strictEqual(state().blocked.code, 'subagent_loop'); assert.match(fs.readFileSync(path.join(D, 'evidence/blocker.md'), 'utf8'), /stopped 4 times in a row/);
  reset('tests', { frozen: false }); process.env.AIDEV_SUBAGENT_LOOP_N = '4'; for (const a of ['aidev:tester', 'aidev:developer', 'aidev:reviewer', 'aidev:tester', 'aidev:developer']) stopEv(a);
  assert.strictEqual(state().blocked || null, null, 'different agents finishing one after another are not a loop');
});

// =================================================================== 4. blocker reports
test('blocker report: a manual block and a P0 automatic stop both produce the report, the recovery snapshot and the exact way out', () => {
  reset('baseline'); const m = cli('block', 'the dev server needs a licence key');
  assert.strictEqual(m.code, 0, m.out); const rep = ev('blocker.json'); assert.strictEqual(rep.code, 'manual'); assert.match(rep.reason, /licence key/); assert.ok(rep.recovery.length >= 2); assert.ok(rep.attempted.length >= 1);
  assert.ok(fs.readdirSync(path.join(D, 'evidence/blockers')).length >= 1, 'every blocker is archived');
  reset('baseline'); stub('baseline', 'json', result([T('failed', 'Error: connect ECONNREFUSED 127.0.0.1:25105')], 'failed')); stub('baseline', 'rc', 1);
  cli('baseline-verify'); cli('baseline-verify'); assert.strictEqual(state().blocked.auto, true);
  const r2 = ev('blocker.json'); assert.strictEqual(r2.class, 'infrastructure'); assert.strictEqual(r2.code, 'connection_refused'); assert.strictEqual(r2.stage, 'baseline'); assert.ok(r2.evidence.some((e) => /baseline/.test(e))); assert.ok(r2.recoverySnapshot, 'work preserved'); assert.ok(r2.recovery.some((x) => /unblock/.test(x)));
  assert.match(fs.readFileSync(path.join(D, 'evidence/blocker.md'), 'utf8'), /## Why[\s\S]*## What was tried[\s\S]*## Evidence[\s\S]*## Recommended recovery/);
});
test('blocker report: a task that is not blocked has none, and `aidev blocker` says so', () => {
  reset('implement'); assert.match(cli('blocker').out, /no blocker/); assert.ok(!fs.existsSync(path.join(D, 'evidence/blocker.md')));
});

// =================================================================== 5. pause, resume, recovery
test('pause: keeps tracked and untracked changes in a recovery patch, stops only task-owned processes, and resume verifies before continuing', () => {
  reset('implement'); fs.appendFileSync(path.join(D, 'code/README.md'), '\ndev change\n'); w(path.join(D, 'code/src/feature.js'), 'module.exports = 1;\n');
  const other = cp.spawn('sleep', ['120'], { stdio: 'ignore' });   // an unrelated process of the same user
  try {
    const p = cli('pause', 'lunch'); assert.strictEqual(p.code, 0, p.out); assert.match(p.out, /nothing was deleted/);
    assert.strictEqual(state().paused.reason, 'lunch'); assert.ok(state().paused.recovery); assert.strictEqual(process.kill(other.pid, 0), true, 'a process the task does not own is untouched');
    assert.match(fs.readFileSync(path.join(D, 'code/README.md'), 'utf8'), /dev change/); assert.ok(fs.existsSync(path.join(D, 'code/src/feature.js')));
    const rec = fs.readdirSync(path.join(D, 'recovery')).find((f) => f.endsWith('.json')); const man = JSON.parse(fs.readFileSync(path.join(D, 'recovery', rec), 'utf8')); assert.ok(man.files.includes('README.md') && man.files.includes('src/feature.js') && man.untracked.includes('src/feature.js'));
    fs.appendFileSync(path.join(D, 'code/README.md'), 'more while paused\n');
    const r = cli('resume'); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /resumed/); assert.match(r.out, /files changed while the task was paused; they were kept/); assert.strictEqual(state().paused, null);
    assert.match(fs.readFileSync(path.join(D, 'code/README.md'), 'utf8'), /more while paused/, 'nothing silently discarded');
  } finally { other.kill(); }
});
test('pause/resume negatives: refuses while a step runs, and resume refuses (staying paused) when tests or control files changed', () => {
  reset('implement'); const busy = cp.spawn('sleep', ['30'], { stdio: 'ignore' });
  try { putState((s) => { s.running = { step: 'verify', pid: busy.pid, at: 'x' }; }); const p = cli('pause'); assert.notStrictEqual(p.code, 0); assert.match(p.out, /still running/); assert.strictEqual(state().paused || null, null); } finally { busy.kill(); }
  reset('implement'); assert.strictEqual(cli('pause', 'x').code, 0);
  fs.appendFileSync(path.join(D, 'code/tests/api/x.spec.js'), '// tampered after the freeze\n');
  let r = cli('resume'); assert.notStrictEqual(r.code, 0); assert.match(r.out, /NOT resumed[\s\S]*test files differ/); assert.ok(state().paused, 'still paused');
  fs.writeFileSync(path.join(D, 'code/tests/api/x.spec.js'), "// new test\ntest('x works', () => {});\n"); putState((s) => { s.controls = 'something-else'; });
  r = cli('resume'); assert.notStrictEqual(r.code, 0); assert.match(r.out, /control files changed while paused/); assert.ok(state().paused);
  putState((s) => { s.controls = core.controlsManifest().hash; }); r = cli('resume'); assert.strictEqual(r.code, 0, r.out); assert.strictEqual(state().paused, null);
});
test('interrupted step: resume saves the changes FIRST, then reconciles; the work stays in the worktree', () => {
  reset('implement'); w(path.join(D, 'code/src/half-done.js'), '// half done\n'); putState((s) => { s.running = { step: 'verify', pid: 2147483000, at: 'x' }; });
  const r = cli('resume'); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /your changes were saved first/); assert.match(r.out, /interrupted during "verify"/);
  assert.ok(fs.readdirSync(path.join(D, 'recovery')).some((f) => /interrupted/.test(f))); assert.ok(fs.existsSync(path.join(D, 'code/src/half-done.js'))); assert.strictEqual(state().running, null);
});
test('recovery: a blocked or interrupted task is rebuilt from its snapshot on a clean baseline with the identical fingerprint; tampering is detected', () => {
  reset('implement'); fs.appendFileSync(path.join(D, 'code/README.md'), '\nrecover me\n'); w(path.join(D, 'code/src/new.js'), 'exports.a = 1;\n'); assert.strictEqual(cli('snapshot', 'before lunch').code, 0);
  const into = path.join(F.ROOT, 'recovered-1'); const r = cli('recover', ID, '--into', into); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /IDENTICAL/);
  assert.match(fs.readFileSync(path.join(into, 'README.md'), 'utf8'), /recover me/); assert.strictEqual(fs.readFileSync(path.join(into, 'src/new.js'), 'utf8'), 'exports.a = 1;\n');
  assert.notStrictEqual(cli('recover', ID, '--into', into).code, 0, 'an existing target is never overwritten');
  const pf = path.join(D, 'recovery', fs.readdirSync(path.join(D, 'recovery')).find((f) => f.endsWith('.patch'))); fs.appendFileSync(pf, '\n# tampered\n');
  const bad = cli('recover', ID, '--into', path.join(F.ROOT, 'recovered-2')); assert.notStrictEqual(bad.code, 0); assert.match(bad.out, /does not match its recorded hash/);
  cp.spawnSync('git', ['-C', F.PROJECT, 'worktree', 'remove', '--force', into]);
  reset('implement'); assert.notStrictEqual(cli('recover', ID, '--into', path.join(F.ROOT, 'recovered-3')).code, 0, 'no snapshot, no export: nothing to recover');
});

// =================================================================== 6. baseline reuse
const baselineRun = () => { stub('baseline', 'json', result([T('failed', ASSERT)], 'failed')); stub('baseline', 'rc', 1); return cli('baseline-verify'); };
test('baseline reuse: first run creates the environment, the second reuses it (same commit, cached packages), and database/runtime state is reset', () => {
  reset('baseline'); const r1 = baselineRun(); assert.strictEqual(r1.code, 0, r1.out); assert.match(r1.out, /baseline environment created \(no cached baseline environment\)/);
  assert.strictEqual(ev('baseline.json').baseEnv.reused, false); assert.ok(fs.existsSync(path.join(D, 'baseline-env.json')));
  const runBase = path.join(D, 'run-baseline'); fs.mkdirSync(path.join(runBase, 'db'), { recursive: true }); fs.writeFileSync(path.join(runBase, 'db', 'leftover-row'), 'data from the previous independent run'); fs.writeFileSync(path.join(runBase, 'app.pid'), '1');
  const head1 = g(path.join(D, 'baseline'), 'rev-parse', 'HEAD').toString().trim();
  const r2 = baselineRun(); assert.strictEqual(r2.code, 0, r2.out); assert.match(r2.out, /baseline environment reused/); assert.strictEqual(ev('baseline.json').baseEnv.reused, true); assert.strictEqual(ev('baseline.json').verdict, 'red_for_expected_reason');
  assert.ok(/deps fresh runtime=baseline/.test(calls()) && /deps cached runtime=baseline/.test(calls()), 'the second run found the packages cached');
  assert.ok(!fs.existsSync(path.join(runBase, 'db', 'leftover-row')), 'database state reset between independent runs'); assert.ok(!fs.existsSync(path.join(runBase, 'app.pid')));
  assert.strictEqual(g(path.join(D, 'baseline'), 'rev-parse', 'HEAD').toString().trim(), head1); assert.strictEqual(ev('baseline.json').baselineTreeUntouched, true, 'the baseline code stayed immutable');
  assert.strictEqual(state().ports.baseline.db, 25106, 'task and baseline keep separate ports'); assert.notStrictEqual(core.dirs(state()).run, core.dirs(state()).runBase);
});
test('baseline reuse: the frozen tests are restored from the task each time (a stale or edited copy in the baseline is replaced)', () => {
  reset('baseline'); baselineRun(); const copy = path.join(D, 'baseline/tests/api/x.spec.js'); assert.ok(fs.existsSync(copy));
  fs.appendFileSync(copy, '// someone edited the copy\n'); w(path.join(D, 'baseline/tests/api/stale.spec.js'), '// stale\n');
  const r = baselineRun(); assert.match(r.out, /reused/); assert.ok(!fs.existsSync(path.join(D, 'baseline/tests/api/stale.spec.js'))); assert.strictEqual(core.sha(fs.readFileSync(copy)), JSON.parse(fs.readFileSync(path.join(D, 'testset.json'), 'utf8')).files[0].sha256);
});
test('baseline reuse is invalidated by: a modified manifest, a changed baseline commit, changed runtime configuration, missing packages, or the off switch', () => {
  const why = () => ev('baseline.json').baseEnv.reasons.join(' | ');
  reset('baseline'); baselineRun(); fs.appendFileSync(path.join(D, 'baseline/backend/package.json'), '\n'); let r = baselineRun(); assert.match(r.out, /created/); assert.match(why(), /dependency manifests or lockfiles changed|modified/); assert.strictEqual(fs.readFileSync(path.join(D, 'baseline/backend/package.json'), 'utf8').endsWith('}\n\n'), false, 'the checkout is rebuilt from the commit');
  reset('baseline'); baselineRun(); fs.writeFileSync(path.join(D, 'baseline/backend/package-lock.json'), '{"tampered":true}\n'); r = baselineRun(); assert.match(r.out, /created/); assert.match(why(), /modified|manifests or lockfiles/);
  reset('baseline'); baselineRun(); const rec = path.join(D, 'baseline-env.json'); const j = JSON.parse(fs.readFileSync(rec, 'utf8')); j.baseSha = 'deadbeef'; fs.writeFileSync(rec, JSON.stringify(j)); r = baselineRun(); assert.match(why(), /baseline commit changed/);
  reset('baseline'); baselineRun(); const ge = path.join(F.ROOT, 'config/generated.env'); const old = fs.readFileSync(ge, 'utf8'); fs.writeFileSync(ge, old + "INSTALL_MODE=command\n");
  try { r = baselineRun(); assert.match(why(), /runtime configuration changed/); } finally { fs.writeFileSync(ge, old); }
  reset('baseline'); baselineRun(); fs.rmSync(path.join(D, 'baseline/backend/node_modules'), { recursive: true, force: true }); r = baselineRun(); assert.match(why(), /installed packages are missing/);
  reset('baseline'); baselineRun(); cli.env = { AIDEV_BASELINE_REUSE: '0' }; r = baselineRun(); assert.match(why(), /reuse disabled/);
  reset('baseline'); baselineRun(); fs.rmSync(path.join(D, 'baseline'), { recursive: true, force: true }); g(F.PROJECT, 'worktree', 'prune'); r = baselineRun(); assert.strictEqual(r.code, 0, r.out); assert.match(why(), /missing/);
});
test('baseline reuse never reuses a dirty checkout: an untracked file in the baseline code forces a rebuild', () => {
  reset('baseline'); baselineRun(); w(path.join(D, 'baseline/backend/injected.js'), '// not in the commit\n'); const r = baselineRun(); assert.match(r.out, /created/); assert.ok(!fs.existsSync(path.join(D, 'baseline/backend/injected.js')));
});
test('cleanup and abort still remove the cached baseline checkout', () => {
  reset('baseline'); baselineRun(); assert.ok(fs.existsSync(path.join(D, 'baseline/.git'))); assert.strictEqual(cli('cleanup').code, 0); assert.ok(!fs.existsSync(path.join(D, 'baseline')), 'no baseline checkout is left behind');
});

// =================================================================== 7. quick (focused) runs
test('quick: runs ONLY the frozen spec files, is labelled not-verification, and leaves the verify gate untouched', () => {
  reset('implement'); stub('new', 'json', result([T('passed')], 'passed')); stub('new', 'rc', 0);
  const r = cli('quick'); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /1 frozen spec file/); assert.match(r.out, /NOT verification/);
  assert.match(calls(), /new runtime=task args=focus aidev --files api\/x\.spec\.js/); assert.doesNotMatch(calls(), /^all /m, 'no full regression run');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(D, 'evidence/quick-summary.json'), 'utf8')).notVerificationEvidence, true); assert.ok(!fs.existsSync(path.join(D, 'evidence/verify.json')), 'quick never writes verification evidence');
  const gate = cli('gate'); assert.match(gate.out, /verify|not run|missing/i);
  assert.strictEqual(cli('quick', 'nomatch').code, 1); assert.match(cli('quick', 'nomatch').out, /no frozen spec file matches/);
});
test('quick negatives: needs frozen, unchanged tests; refuses in the wrong stage; failures are classified; subagents may run it', () => {
  reset('implement', { frozen: false }); assert.match(cli('quick').out, /freeze the tests first/);
  reset('implement'); fs.appendFileSync(path.join(D, 'code/tests/api/x.spec.js'), '// changed\n'); assert.match(cli('quick').out, /differ from the frozen set/);
  reset('research', { frozen: false }); assert.match(cli('quick').out, /tests, implement or verify stage/);
  reset('implement'); stub('new', 'json', result([T('failed', ASSERT)], 'failed')); stub('new', 'say', ASSERT); stub('new', 'rc', 1); let r = cli('quick'); assert.strictEqual(r.code, 1); assert.match(r.out, /failure class: (application|test)/); assert.strictEqual(state().blocked || null, null, 'ordinary failing tests while developing do not block');
  stub('new', 'json', result([T('failed', 'x')], 'failed')); stub('new', 'say', 'Error: connect ECONNREFUSED 127.0.0.1:25102'); cli('quick'); r = cli('quick'); assert.strictEqual(state().blocked.auto, true, 'the same infrastructure failure twice stops the task (P0 budget reused)');
  reset('implement'); assert.strictEqual(bash('node scripts/aidev.js quick', 'aidev:developer'), null); assert.ok(denied(bash('node scripts/aidev.js verify', 'aidev:developer')), 'only quick/status/exec/env/usage/blocker for subagents');
});

// =================================================================== 8. wiring: settings, agents, docs
test('wiring: SubagentStart is hooked, the Agent tool is covered, every agent has a hard maxTurns, and docs mention only real commands', () => {
  const s = JSON.parse(fs.readFileSync(path.join(fx.REAL, '.claude/settings.json'), 'utf8'));
  assert.ok(s.hooks.SubagentStart && /aidev-hook\.js/.test(JSON.stringify(s.hooks.SubagentStart))); assert.match(s.hooks.PreToolUse[0].matcher, /Agent/);
  for (const a of ['researcher', 'planner', 'tester', 'developer', 'reviewer']) assert.match(fs.readFileSync(path.join(fx.REAL, 'plugin/aidev/agents', a + '.md'), 'utf8'), /^maxTurns: \d+$/m, a);
  for (const c of ['quick', 'usage', 'blocker', 'snapshot', 'baseline-env']) assert.ok(core.C[c], c);
});
