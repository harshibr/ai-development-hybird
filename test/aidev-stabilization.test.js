// Day-2 stabilization tests: generic isolation rules, hook fail-closed, hook log / enforcement gate item.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-stab-'));
process.env.AIDEV_ROOT = tmp;
fs.mkdirSync(path.join(tmp, '.aidev/tasks/t1'), { recursive: true });
fs.writeFileSync(path.join(tmp, '.aidev/active'), 't1\n');
const core = require('../scripts/aidev.js');
const hook = require('../scripts/aidev-hook.js');
const iso = (START_CMD, extra = {}) => core.isolationProblems({ START_CMD, ...extra });

test('isolation: databases of any kind must use task port and folder', () => {
  for (const db of ['mongod --port 27017 --dbpath /data/db', 'redis-server --port 6379', 'postgres -p 5433 -D /var/lib/pg', 'mysqld --port=3306']) assert.ok(iso(db).length, db);
  assert.deepStrictEqual(iso('mongod --port ${AIDEV_DB_PORT:-27555} --dbpath ${AIDEV_DB_DIR:-/tmp/x-db} & node server.js'), []);
  assert.deepStrictEqual(iso('redis-server --port ${AIDEV_DB_PORT:-6380} --dir ${AIDEV_DB_DIR:-/tmp/r} & node app.js'), []);
});
test('isolation: hard-coded app PORT, literal ports, docker and fixed paths are flagged', () => {
  assert.ok(iso('PORT=3000 node server.js').some((p) => /PORT/.test(p)));
  assert.deepStrictEqual(iso('PORT="${PORT:-3000}" node server.js'), []);
  assert.ok(iso('node server.js --port 8080').some((p) => /literal port/.test(p)));
  assert.ok(iso('docker run -p 5432:5432 postgres').some((p) => /container/.test(p)));
  assert.ok(iso('mongod --port ${AIDEV_DB_PORT:-1} --dbpath /tmp/fixed').length);
  assert.ok(iso('node s.js', { TEST_DATA_CLEAN_CMD: 'mongosh mongodb://127.0.0.1:27555/db --eval x' }).length);
  assert.deepStrictEqual(iso('node s.js', { TEST_DATA_CLEAN_CMD: 'mongosh mongodb://127.0.0.1:${AIDEV_DB_PORT:-27555}/db --eval x' }), []);
  assert.ok(iso('').length);
});
test('hook: fails CLOSED on its own crash while a task is active, open otherwise', () => {
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'implement', approvals: [], log: [] });
  const out = hook.failClosed({ hook_event_name: 'PreToolUse' }, 'boom');
  assert.strictEqual(out.hookSpecificOutput.permissionDecision, 'deny');
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'completed', approvals: [], log: [] });
  assert.strictEqual(hook.failClosed({ hook_event_name: 'PreToolUse' }, 'boom'), null);
});
test('hook CLI: malformed input with an active task is denied, not allowed', () => {
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'implement', approvals: [], log: [] });
  const r = require('child_process').spawnSync('node', [path.join(__dirname, '../scripts/aidev-hook.js')], { input: '{"hook_event_name":"PreToolUse", broken', encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: tmp } });
  assert.match(r.stdout, /"permissionDecision":"deny"/);
});
test('hook CLI: decisions are logged per task and the gate item reflects missing roles', () => {
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'implement', approvals: [], log: [] });
  const run = (agent) => require('child_process').spawnSync('node', [path.join(__dirname, '../scripts/aidev-hook.js')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push' }, agent_type: agent, cwd: tmp }), encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: tmp } });
  run('aidev:tester');
  const log = fs.readFileSync(path.join(tmp, '.aidev/tasks/t1/hook-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(log[0].agent, 'aidev:tester'); assert.strictEqual(log[0].decision, 'deny');
});

// ---- terminal approval, driven through a REAL pseudo-terminal (python pty), not --attest
const cp = require('child_process');
const viaPty = (typed) => {
  const py = `
import pty, os, sys, time, select
cli, root, typed = sys.argv[1], sys.argv[2], sys.argv[3]
env = dict(os.environ, AIDEV_ROOT=root)
pid, fd = pty.fork()
if pid == 0:
    os.execvpe('node', ['node', cli, 'waive', 'security-audit', 'offline sandbox, audit unreachable'], env)
buf = b''; sent = False; end = time.time() + 20
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.3)
    if r:
        try: d = os.read(fd, 4096)
        except OSError: break
        if not d: break
        buf += d
        if b'to approve' in buf and not sent: os.write(fd, (typed + '\\n').encode()); sent = True
    else:
        try:
            p, st = os.waitpid(pid, os.WNOHANG)
            if p: break
        except ChildProcessError: break
print(buf.decode(errors='replace'))`;
  return cp.spawnSync('python3', ['-I', '-c', py, path.join(__dirname, '../scripts/aidev.js'), tmp, typed], { encoding: 'utf8' }).stdout;
};
test('terminal approval: wrong phrase is rejected, exact phrase is accepted with method "tty"', () => {
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'implement', approvals: [], log: [] });
  const bad = viaPty('yes please');
  assert.match(bad, /Not approved/);
  assert.strictEqual(core.loadState('t1').approvals.length, 0);
  const hash = core.sha('offline sandbox, audit unreachable').slice(0, 8);
  const good = viaPty(`APPROVE waiver:security-audit ${hash}`);
  assert.match(good, /waived security-audit/);
  const a = core.loadState('t1').approvals;
  assert.strictEqual(a.length, 1); assert.strictEqual(a[0].method, 'tty');
});
test('approval without a terminal and without --attest is refused', () => {
  const r = cp.spawnSync('node', [path.join(__dirname, '../scripts/aidev.js'), 'waive', 'security-audit', 'some long enough reason'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: tmp }, input: 'APPROVE x\n' });
  assert.notStrictEqual(r.status, 0); assert.match(r.stderr + r.stdout, /needs a human at a terminal/i);
});

// ---- patch preservation: work exists only uncommitted in a worktree; it must export, re-apply to a clean baseline, and survive removal
test('patch export: modified + new + binary files re-apply to a clean baseline with an identical fingerprint', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-patch-'));
  const proj = path.join(root, 'workspace/code'); fs.mkdirSync(proj, { recursive: true });
  const g = (cwd, ...a) => cp.execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  g(proj, 'init', '-q'); fs.writeFileSync(path.join(proj, 'a.txt'), 'one\n'); g(proj, 'add', '.'); g(proj, 'commit', '-qm', 'base');
  const base = g(proj, 'rev-parse', 'HEAD').trim();
  const r = cp.spawnSync('node', ['-e', `
    process.env.AIDEV_ROOT=${JSON.stringify(root)}; const c=require(${JSON.stringify(path.join(__dirname, '../scripts/aidev.js'))});
    const fs=require('fs'),path=require('path'),cp=require('child_process'); const root=${JSON.stringify(root)};
    const st={schema:1,id:'p1',title:'p',mode:'full',stage:'completed',approvals:[],log:[],baseSha:${JSON.stringify(base)},branch:'aidev/p1'};
    const d=c.dirs(st); fs.mkdirSync(d.task,{recursive:true}); c.saveState(st);
    cp.execFileSync('git',['worktree','add','-q','-b','aidev/p1',d.code,st.baseSha],{cwd:${JSON.stringify(proj)}});
    fs.writeFileSync(path.join(d.code,'a.txt'),'one\\ntwo\\n'); fs.writeFileSync(path.join(d.code,'new.txt'),'brand new\\n'); fs.writeFileSync(path.join(d.code,'bin.dat'),Buffer.from([0,1,2,255,254]));
    const before=c.treeFingerprint(d.code); const rec=c.exportPatch(st); const after=c.treeFingerprint(d.code);
    cp.execFileSync('git',['worktree','remove','--force',d.code],{cwd:${JSON.stringify(proj)}});            // simulate cleanup
    const fp=c.applyPatchClean(st,path.join(root,'clean'),rec);
    console.log(JSON.stringify({before,after,rec:rec.fingerprint,fp,files:rec.files,a:fs.readFileSync(path.join(root,'clean/a.txt'),'utf8'),n:fs.readFileSync(path.join(root,'clean/new.txt'),'utf8'),bin:[...fs.readFileSync(path.join(root,'clean/bin.dat'))]}));
  `], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.strictEqual(o.before, o.after, 'export must not alter the worktree fingerprint (intent-to-add undone)');
  assert.strictEqual(o.fp, o.rec); assert.strictEqual(o.a, 'one\ntwo\n'); assert.strictEqual(o.n, 'brand new\n'); assert.deepStrictEqual(o.bin, [0, 1, 2, 255, 254]);
  assert.deepStrictEqual(o.files, ['a.txt', 'bin.dat', 'new.txt']);
});

test('hook: project loading is allowed only for the main thread with no running task', () => {
  const b = (agent) => hook.decideBash({ agent_type: agent, tool_input: { command: 'scripts/load-project.sh /x/repo.git --force' } }, core.activeState());
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'completed', approvals: [], log: [] });
  assert.strictEqual(b(undefined), null);
  assert.strictEqual(b('aidev:developer').decision, 'deny');
  core.saveState({ schema: 1, id: 't1', title: 'x', mode: 'full', stage: 'implement', approvals: [], log: [] });
  assert.strictEqual(b(undefined).decision, 'deny');
});
