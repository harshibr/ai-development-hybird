// Release integration tests. Everything is disposable and local: a bare "origin", a temp project, stub gate scripts, a stub `gh`
// and a local HTTP "staging health" server. NOTHING here proves a real GitHub Actions or Coolify deployment.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const http = require('http');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-rel-'));
process.env.AIDEV_ROOT = ROOT;
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const core = require('../scripts/aidev.js');
const hook = require('../scripts/aidev-hook.js');
const REAL = path.join(__dirname, '..');
const CLI = path.join(REAL, 'scripts', 'aidev.js');
const PROJECT = path.join(ROOT, 'workspace', 'code');
const ORIGIN = path.join(ROOT, 'origin.git');
const ID = 't-test';
const g = (cwd, ...a) => cp.execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const w = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };

// real release.sh / branch-setup.sh / lib.sh are used; only the three quality-gate scripts are stubs
function setupScripts() {
  const sd = path.join(ROOT, 'scripts'); fs.rmSync(sd, { recursive: true, force: true }); fs.mkdirSync(sd);
  const stubs = ['test-integrity.sh', 'security-check.sh', 'run-tests.sh'];
  for (const f of fs.readdirSync(path.join(REAL, 'scripts'))) { if (stubs.includes(f)) continue; fs.symlinkSync(path.join(REAL, 'scripts', f), path.join(sd, f)); }
  for (const f of stubs) { w(path.join(sd, f), '#!/usr/bin/env bash\nR="$(dirname "$0")/.."\n[ -f "$R/gate.hook" ] && bash "$R/gate.hook"\nexit "$(cat "$R/gate.rc" 2>/dev/null || echo 0)"\n'); fs.chmodSync(path.join(sd, f), 0o755); }
  w(path.join(ROOT, 'config', 'project.env'), '');
}
function fixture({ remoteStaging = false } = {}) {
  for (const d of ['workspace', 'origin.git', '.aidev', 'logs', 'gate.rc', 'gate.hook', 'other']) fs.rmSync(path.join(ROOT, d), { recursive: true, force: true });
  setupScripts();
  g(ROOT, 'init', '-q', '--bare', '-b', 'main', ORIGIN);
  const seed = path.join(ROOT, 'other'); g(ROOT, 'clone', '-q', ORIGIN, seed); g(seed, 'checkout', '-q', '-b', 'main');
  w(path.join(seed, 'README.md'), 'readme\n'); w(path.join(seed, 'src/app.js'), 'module.exports = 1;\n'); g(seed, 'add', '-A'); g(seed, 'commit', '-qm', 'init'); g(seed, 'push', '-q', 'origin', 'main');
  if (remoteStaging) { g(seed, 'checkout', '-q', '-b', 'staging'); w(path.join(seed, 'NOTES.md'), 'n\n'); g(seed, 'add', '-A'); g(seed, 'commit', '-qm', 'staging work'); g(seed, 'push', '-q', 'origin', 'staging'); }
  g(ROOT, 'clone', '-q', ORIGIN, PROJECT); g(PROJECT, 'config', 'user.email', 't@t'); g(PROJECT, 'config', 'user.name', 't');
  g(PROJECT, 'checkout', '-q', remoteStaging ? 'staging' : '-b'.length ? 'main' : 'main'); if (!remoteStaging) g(PROJECT, 'checkout', '-q', '-b', 'staging');
  // loaded-project state at task start: harness + workflow + an install artefact, all uncommitted
  w(path.join(PROJECT, 'tests/modules.json'), '{"m":[]}\n'); w(path.join(PROJECT, 'tests/api/h.spec.js'), '// harness\n'); w(path.join(PROJECT, '.github/workflows/pipeline.yml'), 'name: pipeline\n'); w(path.join(PROJECT, 'client/package-lock.json'), '{}\n');
  const head = g(PROJECT, 'rev-parse', 'HEAD'); g(PROJECT, 'add', '-A'); const tree = g(PROJECT, 'write-tree');
  const base = g(PROJECT, 'commit-tree', tree, '-p', head, '-m', 'snapshot'); g(PROJECT, 'reset', '-q');
  const st = { schema: 1, id: ID, title: 'Add stats endpoint', mode: 'light', stage: 'completed', approvals: [], log: [], baseSha: base, branch: 'aidev/' + ID, project: { head, branch: 'staging' }, controls: core.controlsManifest().hash };
  const d = core.dirs(st); fs.mkdirSync(d.task, { recursive: true });
  g(PROJECT, 'worktree', 'add', '-q', '-b', st.branch, d.code, base);
  w(path.join(d.code, 'src/app.js'), 'module.exports = 2;\n'); w(path.join(d.code, 'src/stats.js'), 'module.exports = {};\n'); w(path.join(d.code, 'tests/modules.json'), '{"m":["stats"]}\n');
  const rec = core.exportPatch(st); st.patch = { file: 'final.patch', sha256: rec.patchSha256 };
  g(PROJECT, 'worktree', 'remove', '--force', d.code);
  core.writeJSON(path.join(d.task, 'report.json'), { schema: 1, task: ID, fingerprint: rec.fingerprint, gate: { ok: true, items: [{ name: 'new_tests', status: 'passed', mandatory: true }, { name: 'browser', status: 'not_applicable', mandatory: true }] } });
  const approveFinal = () => { st.approvals = [{ kind: 'final', hash: core.sha(fs.readFileSync(path.join(d.task, 'report.json'))), at: 'x', method: 'tty' }]; };
  approveFinal(); core.saveState(st); fs.writeFileSync(path.join(ROOT, '.aidev/active'), ID + '\n');
  return { st, d, rec, approveFinal, status: () => g(PROJECT, 'status', '--porcelain', '-uall'), request: () => core.releaseInternals.buildRequest(core.loadState(ID)) };
}
const problems = (fx) => fx.request().problems.join(' | ');
const tipOf = (b) => g(ORIGIN, 'rev-parse', '-q', '--verify', 'refs/heads/' + b);

test('release-prep refuses a completed task that carries approved security debt: it is not security-clean, so not release-ready', () => {
  const x = fixture(); assert.doesNotMatch(problems(x), /security-clean/, 'control: a task without debt is not refused for it');
  const rp = path.join(x.d.task, 'report.json'); const r = JSON.parse(fs.readFileSync(rp, 'utf8')); r.security = { clean: false, preExisting: 3 }; fs.writeFileSync(rp, JSON.stringify(r));
  x.approveFinal(); core.saveState(x.st);
  assert.match(problems(x), /not security-clean: 3 pre-existing high\/critical dependency advisory/);
  r.security = { clean: true, preExisting: 0 }; fs.writeFileSync(rp, JSON.stringify(r)); x.approveFinal(); core.saveState(x.st);
  assert.doesNotMatch(problems(x), /security-clean/, 'a clean task is not refused');
});

// ---- real pseudo-terminal driver: (needle -> reply) steps
const PY = `
import pty, os, sys, time, select, json
node, cli, args, steps = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])
pid, fd = pty.fork()
if pid == 0: os.execv(node, [node, cli] + args)
buf = b''; sent = 0; end = time.time() + 150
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
function pty(args, steps = [], env = {}) {
  const r = cp.spawnSync('python3', ['-I', '-c', PY, process.execPath, CLI, JSON.stringify(args), JSON.stringify(steps)], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 170000 });
  const m = /EXIT:(-?\d+)/.exec(r.stdout || ''); return { out: r.stdout || '', code: m ? +m[1] : -1 };
}
const approve = (hash8) => pty(['approve', 'release-staging', ID], [['to approve', `APPROVE release-staging ${hash8}`]]);
const release = (extra = [], confirm = true) => pty(['release', 'staging', ID, ...extra], confirm ? [['to commit and push', `RELEASE ${JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/request.json'))).hash.slice(0, 8)}`]] : []);
function prepAndApprove(fx) {
  core.C['release-prep']({ _: [ID] }); const rq = JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/request.json')));
  assert.deepStrictEqual(rq.problems, []); const r = approve(rq.hash.slice(0, 8)); assert.match(r.out, /release to staging approved/); return rq;
}
const quiet = (f) => { const l = console.log; console.log = () => {}; try { return f(); } finally { console.log = l; } };

test('prep: a completed verified task is releasable, and prep changes nothing in the checkout', () => {
  const fx = fixture(); const before = fx.status();
  quiet(() => core.C['release-prep']({ _: [ID] }));
  const rq = JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/request.json')));
  assert.deepStrictEqual(rq.problems, []); assert.deepStrictEqual(rq.request.files, ['src/app.js', 'src/stats.js', 'tests/modules.json']);
  assert.deepStrictEqual(rq.request.harness.map((h) => h.path), ['.github/workflows/pipeline.yml', 'tests/api/h.spec.js', 'tests/modules.json']);
  assert.deepStrictEqual(rq.request.carried, ['client/package-lock.json']);
  assert.strictEqual(fx.status(), before, 'prep must not touch the checkout');
  assert.ok(!fs.existsSync(path.join(PROJECT, '.git/info/exclude')) || !/aidev-release/.test(fs.readFileSync(path.join(PROJECT, '.git/info/exclude'), 'utf8')));
});
test('NEG prep: task not completed / missing final approval / failed mandatory check / modified patch / modified report / controls changed', () => {
  let fx = fixture(); let st = core.loadState(ID); st.stage = 'verify'; core.saveState(st); assert.match(problems(fx), /not completed/);
  fx = fixture(); st = core.loadState(ID); st.approvals = []; core.saveState(st); assert.match(problems(fx), /final approval is missing/);
  fx = fixture(); st = core.loadState(ID); st.approvals[0].method = 'attested'; core.saveState(st); assert.match(problems(fx), /not typed in a terminal/);
  fx = fixture(); const rp = path.join(fx.d.task, 'report.json'); const rep = JSON.parse(fs.readFileSync(rp)); rep.gate.items[0].status = 'failed'; rep.gate.ok = false; core.writeJSON(rp, rep); fx.approveFinal(); st = core.loadState(ID); st.approvals = [{ kind: 'final', hash: core.sha(fs.readFileSync(rp)), method: 'tty' }]; core.saveState(st);
  assert.match(problems(fx), /gate was not satisfied/); assert.match(problems(fx), /new_tests=failed/);
  fx = fixture(); fs.appendFileSync(path.join(fx.d.task, 'final.patch'), '\n# tampered\n'); assert.match(problems(fx), /final\.patch was modified/);
  fx = fixture(); fs.appendFileSync(path.join(fx.d.task, 'report.json'), '\n'); assert.match(problems(fx), /final approval is missing, revoked, or no longer matches/);
  fx = fixture(); w(path.join(ROOT, '.claude/settings.json'), '{"changed":true}'); assert.match(problems(fx), /controls .*changed since this task was verified/);
});
test('NEG prep: dirty checkout, unrelated untracked file, staged file, edited carried file', () => {
  let fx = fixture(); fs.appendFileSync(path.join(PROJECT, 'README.md'), 'x\n'); assert.match(problems(fx), /README\.md \(modified\)/);
  fx = fixture(); w(path.join(PROJECT, 'scratch.txt'), 's'); assert.match(problems(fx), /scratch\.txt \(new, not part of the task baseline\)/);
  fx = fixture(); g(PROJECT, 'add', 'client/package-lock.json'); assert.match(problems(fx), /staged/);
  fx = fixture(); w(path.join(PROJECT, 'client/package-lock.json'), '{"edited":1}'); assert.match(problems(fx), /package-lock\.json/);
});
test('NEG prep: failed patch application, moved checkout, unverified local commits, main ahead of staging', () => {
  let fx = fixture(); fs.rmSync(path.join(PROJECT, 'tests/modules.json')); assert.match(problems(fx), /patch does not apply/);
  fx = fixture(); g(PROJECT, 'commit', '--allow-empty', '-qm', 'local extra'); assert.match(problems(fx), /moved since the task started/);
  fx = fixture({ remoteStaging: true }); const st = core.loadState(ID); assert.deepStrictEqual(JSON.parse(JSON.stringify(st.project.branch)), 'staging'); assert.ok(!/not on origin/.test(problems(fx)));
  fx = fixture(); const o = path.join(ROOT, 'other'); g(o, 'checkout', '-q', 'main'); w(path.join(o, 'hotfix.txt'), 'h'); g(o, 'add', '-A'); g(o, 'commit', '-qm', 'main moved'); g(o, 'push', '-q', 'origin', 'main'); g(PROJECT, 'fetch', '-q', 'origin');
  assert.match(problems(fx), /origin\/main has commits that staging lacks/);
});
test('approval is terminal-only and bound to the exact request', () => {
  const fx = fixture(); quiet(() => core.C['release-prep']({ _: [ID] }));
  const bad = pty(['approve', 'release-staging', ID], [['to approve', 'yes please']]); assert.match(bad.out, /Not approved/); assert.strictEqual(core.loadState(ID).approvals.filter((a) => a.kind === 'release-staging').length, 0);
  const att = cp.spawnSync('node', [CLI, 'approve', 'release-staging', ID, '--attest', 'x'], { encoding: 'utf8', env: process.env }); assert.match(att.stderr, /typed in a terminal/);
  prepAndApprove(fx); const hash = fx.request().hash; assert.ok(core.releaseInternals.validRelease(core.loadState(ID), hash));
  fs.appendFileSync(path.join(fx.d.task, 'final.patch'), '#x'); assert.ok(fx.request().problems.length); // any later change makes the request invalid
  const st = core.loadState(ID); assert.ok(!core.releaseInternals.validRelease(st, 'deadbeef' + hash.slice(8)));
});
test('hook: agents cannot approve, release, report, or run release.sh', () => {
  const pre = (command, agent) => hook.handle({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, agent_type: agent, cwd: ROOT });
  for (const c of ['node scripts/aidev.js approve release-staging', 'node scripts/aidev.js release staging', 'node scripts/aidev.js release-report', 'scripts/release.sh staging', 'gh run list', 'git push origin staging'])
    for (const agent of [undefined, 'aidev:developer']) assert.strictEqual(pre(c, agent).hookSpecificOutput.permissionDecision, 'deny', c);
  assert.strictEqual(pre('node scripts/aidev.js release-prep staging', undefined), null);
});

test('SUCCESS: approved release = separate harness commit + feature commit, carried files untouched, only approved ref pushed', () => {
  const fx = fixture(); prepAndApprove(fx); const orig = fx.status();
  const r = release(); assert.strictEqual(r.code, 0, r.out); assert.match(r.out, /PUSHED [0-9a-f]{40}/);
  const log = g(ORIGIN, 'log', '--format=%s', 'staging').split('\n');
  assert.deepStrictEqual(log.slice(0, 2), ['AI: Add stats endpoint [t-test]', 'chore: add aidev test harness and CI workflow (initial project setup)']);
  assert.deepStrictEqual(g(ORIGIN, 'show', '--name-only', '--format=', 'staging').split('\n').sort(), ['src/app.js', 'src/stats.js', 'tests/modules.json']);
  assert.deepStrictEqual(g(ORIGIN, 'show', '--name-only', '--format=', 'staging~1').split('\n').sort(), ['.github/workflows/pipeline.yml', 'tests/api/h.spec.js', 'tests/modules.json']);
  assert.ok(!g(ORIGIN, 'ls-tree', '-r', '--name-only', 'staging').includes('client/package-lock.json'), 'carried file must not be released');
  assert.strictEqual(fx.status(), '?? client/package-lock.json'); assert.ok(fs.existsSync(path.join(PROJECT, 'client/package-lock.json')));
  assert.strictEqual(g(ORIGIN, 'rev-parse', 'staging'), g(PROJECT, 'rev-parse', 'HEAD')); assert.strictEqual(tipOf('main') !== tipOf('staging'), true);
  assert.strictEqual(core.treeFingerprint(PROJECT) === core.treeFingerprint(PROJECT), true);
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json'))); assert.strictEqual(j.state, 'pushed'); assert.deepStrictEqual(j.warnings, []);
  assert.ok(!/aidev-release/.test(fs.readFileSync(path.join(PROJECT, '.git/info/exclude'), 'utf8')), 'temporary exclude removed');
  assert.match(fs.readFileSync(path.join(ROOT, 'logs/releases.log'), 'utf8'), /staging-push/);
  assert.notStrictEqual(orig, '');
  assert.match(release().out, /already released/);
});
test('SUCCESS on an existing remote staging branch (second release, no harness to commit)', () => {
  const fx = fixture({ remoteStaging: true }); prepAndApprove(fx); const before = tipOf('staging');
  const r = release(); assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(g(ORIGIN, 'rev-list', '--count', `${before}..staging`), '2'); assert.strictEqual(g(ORIGIN, 'rev-list', '--merges', '--count', 'staging'), '0');
});
test('NEG release: no approval, then changed remote staging tip, both stop before touching anything', () => {
  const fx = fixture({ remoteStaging: true }); quiet(() => core.C['release-prep']({ _: [ID] })); const before = fx.status(); const remoteBefore = tipOf('staging');
  let r = release(); assert.notStrictEqual(r.code, 0); assert.match(r.out, /no valid terminal approval/); assert.strictEqual(fx.status(), before);
  prepAndApprove(fx); const o = path.join(ROOT, 'other'); g(o, 'checkout', '-q', 'staging'); w(path.join(o, 'late.txt'), 'l'); g(o, 'add', '-A'); g(o, 'commit', '-qm', 'someone else pushed'); g(o, 'push', '-q', 'origin', 'staging');
  const moved = tipOf('staging'); r = release(); assert.notStrictEqual(r.code, 0); assert.match(r.out, /Changed since the request: .*stagingTip/); assert.strictEqual(tipOf('staging'), moved); assert.notStrictEqual(moved, remoteBefore);
  assert.strictEqual(fx.status(), before); assert.strictEqual(g(PROJECT, 'rev-parse', 'HEAD'), fx.st.project.head);
});
test('NEG release: wrong typed confirmation changes nothing', () => {
  const fx = fixture(); prepAndApprove(fx); const before = fx.status(); const r = pty(['release', 'staging', ID], [['to commit and push', 'RELEASE nope']]);
  assert.notStrictEqual(r.code, 0); assert.match(r.out, /not confirmed/); assert.strictEqual(fx.status(), before); assert.ok(!fs.existsSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json')));
});
test('NEG release: mandatory local gate (release.sh) fails -> nothing pushed, checkout restored automatically', () => {
  const fx = fixture(); prepAndApprove(fx); const before = fx.status(); fs.writeFileSync(path.join(ROOT, 'gate.rc'), '1');
  const r = release(); assert.notStrictEqual(r.code, 0); assert.match(r.out, /Gate failed: NOTHING was pushed/);
  assert.strictEqual(g(ORIGIN, 'branch', '--list', 'staging'), ''); assert.strictEqual(fx.status(), before); assert.strictEqual(g(PROJECT, 'rev-parse', 'HEAD'), fx.st.project.head);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json'))).state, 'rolled_back');
  fs.writeFileSync(path.join(ROOT, 'gate.rc'), '0'); assert.strictEqual(release().code, 0); // and the retry works
});
test('NEG release: failed git push -> not reported as released; --recover restores the checkout', () => {
  const fx = fixture(); prepAndApprove(fx); const before = fx.status();
  w(path.join(ORIGIN, 'hooks/pre-receive'), '#!/bin/sh\necho rejected-by-test >&2\nexit 1\n'); fs.chmodSync(path.join(ORIGIN, 'hooks/pre-receive'), 0o755);
  const r = release(); assert.notStrictEqual(r.code, 0); assert.match(r.out, /push failed/); assert.strictEqual(g(ORIGIN, 'branch', '--list', 'staging'), '');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json'))).state, 'committed_not_pushed');
  assert.notStrictEqual(g(PROJECT, 'rev-parse', 'HEAD'), fx.st.project.head); // commits exist locally
  assert.match(release().out, /stopped at "committed_not_pushed"/);
  const rc = pty(['release', 'staging', ID, '--recover']); assert.strictEqual(rc.code, 0, rc.out); assert.match(rc.out, /rolled back/);
  assert.strictEqual(fx.status(), before); assert.strictEqual(g(PROJECT, 'rev-parse', 'HEAD'), fx.st.project.head);
});
test('NEG release: remote staging moves DURING release.sh (race) -> guard blocks the push, no unverified merge is pushed', () => {
  const fx = fixture({ remoteStaging: true }); prepAndApprove(fx);
  const o = path.join(ROOT, 'other'); w(path.join(ROOT, 'gate.hook'), `#!/usr/bin/env bash\nset -e\ncd "${o}"\ngit checkout -q staging\necho race > race.txt\ngit add -A\ngit commit -qm racing-push\ngit push -q origin staging\n`);
  const r = release(); assert.notStrictEqual(r.code, 0); assert.match(r.out, /remote staging changed since approval|merge commit found/);
  assert.match(g(ORIGIN, 'log', '-1', '--format=%s', 'staging'), /racing-push/); assert.strictEqual(g(ORIGIN, 'rev-list', '--merges', '--count', 'staging'), '0');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json'))).state, 'committed_not_pushed');
});
test('NEG release: process killed mid-release (SIGKILL) -> journal blocks a blind retry, --recover restores, retry succeeds', () => {
  const fx = fixture(); prepAndApprove(fx); const before = fx.status();
  w(path.join(ROOT, 'gate.hook'), '#!/usr/bin/env bash\nP=$PPID; P=$(ps -o ppid= -p $P | tr -d " "); P=$(ps -o ppid= -p $P | tr -d " "); kill -9 $P\nsleep 1\n');
  release(); const j = JSON.parse(fs.readFileSync(path.join(ROOT, '.aidev/tasks', ID, 'release/journal.json'))); assert.strictEqual(j.state, 'releasing'); assert.strictEqual(g(ORIGIN, 'branch', '--list', 'staging'), '');
  fs.rmSync(path.join(ROOT, 'gate.hook')); assert.match(release().out, /stopped at "releasing"/);
  const rc = pty(['release', 'staging', ID, '--recover']); assert.strictEqual(rc.code, 0, rc.out); assert.strictEqual(fx.status(), before); assert.strictEqual(g(PROJECT, 'rev-parse', 'HEAD'), fx.st.project.head);
  assert.strictEqual(release().code, 0); assert.strictEqual(g(ORIGIN, 'rev-list', '--count', 'staging..staging'), '0');
});

// ---- release report with a stub `gh` and a local health server
const SHA = 'a'.repeat(40); const OTHER = 'b'.repeat(40);
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-gh-')); const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-ghdata-'));
w(path.join(bin, 'gh'), `#!${process.execPath}\nconst fs=require('fs');const a=process.argv.slice(2);const k=a[0]==='api'?'api':a[0]+'-'+a[1];\nconst f=process.env.GH_STUB+'/'+k+'.json';if(!fs.existsSync(f)){console.error('gh: stub has no '+k);process.exit(1)}process.stdout.write(fs.readFileSync(f))\n`); fs.chmodSync(path.join(bin, 'gh'), 0o755);
process.env.PATH = bin + path.delimiter + process.env.PATH; process.env.GH_STUB = stubDir;
let health = { status: 'ok', commit: SHA }; let healthCode = 200;
const srv = http.createServer((q, s) => { s.statusCode = healthCode; s.end(JSON.stringify(health)); }); let PORT = 0;
test.before(() => new Promise((r) => srv.listen(0, '127.0.0.1', () => { PORT = srv.address().port; r(); })));
test.after(() => srv.close());
const J = (n, o) => w(path.join(stubDir, n + '.json'), typeof o === 'string' ? o : JSON.stringify(o));
const step = (name, c) => ({ name, status: 'completed', conclusion: c });
function stubs({ ci = 'success', ciStatus = 'completed', job = 'success', tests = 'success', url = true, runs = true } = {}) {
  for (const f of fs.readdirSync(stubDir)) fs.rmSync(path.join(stubDir, f));
  J('run-list', runs ? [{ databaseId: 7, workflowName: 'pipeline', status: ciStatus, conclusion: ciStatus === 'completed' ? ci : '', url: 'http://run/7' }] : []);
  J('run-view', { jobs: [{ name: 'test', status: 'completed', conclusion: ci }, { name: 'deploy-staging', status: 'completed', conclusion: job, steps: job === 'skipped' ? [] : [step('Wait for the deploy to finish', job), step('FULL tests on the real staging (API + browsers, with the pre-made test accounts)', tests)] }] });
  J('variable-list', url ? [{ name: 'STAGING_URL', value: `http://127.0.0.1:${PORT}` }] : []);
  health = { status: 'ok', commit: SHA }; healthCode = 200;
}
const report = async () => { const st = core.loadState(ID); return core.releaseInternals.gather(st, { pushedSha: SHA, branch: 'staging' }); };
test('report: SUCCESS only when CI, deploy job, staging tests and the exact deployed commit all pass', async () => {
  fixture(); stubs(); const R = await report(); assert.strictEqual(R.overall, 'success', JSON.stringify(R.reasons));
});
test('report NEG: failed CI, pending CI, no run yet', async () => {
  fixture(); stubs({ ci: 'failure', job: 'success' }); let R = await report(); assert.strictEqual(R.overall, 'failed'); assert.strictEqual(R.checks.ci.status, 'failed'); assert.ok(R.notes.some((n) => /DEPLOYED WITH CI FAILED/.test(n)));
  stubs({ ciStatus: 'in_progress' }); R = await report(); assert.strictEqual(R.overall, 'incomplete'); assert.strictEqual(R.checks.ci.status, 'pending');
  stubs({ runs: false }); R = await report(); assert.strictEqual(R.overall, 'incomplete'); assert.strictEqual(R.checks.ci.status, 'pending');
});
test('report NEG: deployed commit is different / older / missing / non-commit / unreachable', async () => {
  fixture(); stubs(); health = { commit: OTHER }; J('api', { status: 'diverged' }); let R = await report(); assert.strictEqual(R.overall, 'failed'); assert.strictEqual(R.checks.deployed_commit.status, 'failed');
  J('api', { status: 'ahead' }); R = await report(); assert.strictEqual(R.checks.deployed_commit.status, 'pending'); assert.strictEqual(R.overall, 'incomplete');
  health = { commit: OTHER }; fs.rmSync(path.join(stubDir, 'api.json')); R = await report(); assert.strictEqual(R.checks.deployed_commit.status, 'failed'); // unknown relation is never success
  health = { status: 'ok' }; R = await report(); assert.strictEqual(R.checks.deployed_commit.status, 'unverified'); assert.strictEqual(R.overall, 'incomplete'); assert.ok(R.notes.some((n) => /expose the running commit/.test(n)));
  health = { commit: 'not-a-sha' }; R = await report(); assert.strictEqual(R.checks.deployed_commit.status, 'unverified');
  healthCode = 503; R = await report(); assert.strictEqual(R.checks.deployed_commit.status, 'unverified'); assert.notStrictEqual(R.overall, 'success');
});
test('report NEG: missing STAGING_URL (deploy job skipped), failed staging tests, GitHub unreadable', async () => {
  fixture(); stubs({ url: false, job: 'skipped' }); let R = await report(); assert.strictEqual(R.checks.deploy_job.status, 'skipped'); assert.strictEqual(R.checks.deployed_commit.status, 'unverified'); assert.strictEqual(R.overall, 'incomplete'); assert.ok(R.notes.some((n) => /STAGING_URL is not set/.test(n)));
  stubs({ job: 'failure', tests: 'failure' }); R = await report(); assert.strictEqual(R.checks.staging_tests.status, 'failed'); assert.strictEqual(R.overall, 'failed');
  for (const f of fs.readdirSync(stubDir)) fs.rmSync(path.join(stubDir, f)); R = await report(); assert.strictEqual(R.checks.ci.status, 'unknown'); assert.notStrictEqual(R.overall, 'success');
});
test('report: needs a human terminal and a pushed release', () => {
  fixture(); let r = cp.spawnSync('node', [CLI, 'release-report', ID], { encoding: 'utf8', env: process.env }); assert.match(r.stderr, /nothing was pushed/);
  const st = core.loadState(ID); fs.mkdirSync(path.join(core.taskDir(ID), 'release'), { recursive: true }); core.writeJSON(path.join(core.taskDir(ID), 'release/journal.json'), { state: 'pushed', pushedSha: SHA, branch: 'staging' });
  r = cp.spawnSync('node', [CLI, 'release-report', ID], { encoding: 'utf8', env: process.env }); assert.match(r.stderr, /needs a human at a terminal/); assert.ok(st);
});
