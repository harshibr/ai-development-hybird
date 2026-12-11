// Fresh-installation tests: the platform copied into an EMPTY directory (no runtime state), with stub claude/gh and, in some cases,
// a stub old `node`. Nothing here touches real logins, GitHub or the user's home.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const REAL = path.join(__dirname, '..');
const sh = (cmd, cwd, env = {}) => cp.spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });

function freshInstall() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-fresh-'));
  const files = cp.execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: REAL, encoding: 'utf8' }).split('\n').filter(Boolean).filter((f) => fs.existsSync(path.join(REAL, f)));
  for (const f of files) { const d = path.join(dir, f); fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(path.join(REAL, f), d); fs.chmodSync(d, fs.statSync(path.join(REAL, f)).mode); }
  const bin = path.join(dir, '..', path.basename(dir) + '-bin'); fs.mkdirSync(bin);
  const home = path.join(dir, '..', path.basename(dir) + '-home'); fs.mkdirSync(home);
  const w = (n, t) => { fs.writeFileSync(path.join(bin, n), t); fs.chmodSync(path.join(bin, n), 0o755); };
  w('claude', `#!/bin/sh\ncase "$1" in --version) echo "2.1.160 (Claude Code)";; auth) exit 0;; plugin) exit 0;; *) echo "$@" > "${bin}/claude.args";; esac\n`);
  w('gh', '#!/bin/sh\nexit 0\n');
  return { dir, bin, home, files, env: { PATH: bin + path.delimiter + process.env.PATH, HOME: home } };
}
const out = (r) => (r.stdout || '') + (r.stderr || '');

test('a fresh copy has no runtime state or secrets', () => {
  const f = freshInstall();
  for (const bad of ['.env', '.aidev', 'workspace/code', 'config/generated.env', 'config/active.env', 'node_modules', 'logs/releases.log']) assert.ok(!fs.existsSync(path.join(f.dir, bad)), bad);
  assert.ok(!f.files.some((x) => /(^|\/)\.env$|\.pem$|\.key$|\.log$|^workspace\/code\/|^\.aidev\//.test(x)));
  for (const p of ['.env', '.aidev/x', 'workspace/code/x', 'config/generated.env', 'config/projects/p.env', 'logs/a.log', 'backups/x', '.run/x']) assert.strictEqual(cp.spawnSync('git', ['check-ignore', '-q', p], { cwd: REAL }).status, 0, p + ' must be git-ignored');
});
test('setup.sh works in an empty directory, is repeatable, creates .env and fixes permissions', () => {
  const f = freshInstall(); for (const x of ['scripts/aidev.js', 'scripts/setup.sh']) fs.chmodSync(path.join(f.dir, x), 0o644);
  let r = sh('bash scripts/setup.sh', f.dir, f.env); assert.strictEqual(r.status, 0, out(r)); assert.match(out(r), /hook selftest: OK/); assert.match(out(r), /Setup done/);
  assert.ok(fs.existsSync(path.join(f.dir, '.env'))); assert.ok(fs.statSync(path.join(f.dir, 'scripts/aidev.js')).mode & 0o111);
  r = sh('scripts/setup.sh', f.dir, f.env); assert.strictEqual(r.status, 0, out(r));
});
test('doctor.sh in a fresh install has nothing blocking and validates plugin + hook', () => {
  const f = freshInstall(); sh('scripts/setup.sh', f.dir, f.env);
  const r = sh('scripts/doctor.sh --offline', f.dir, f.env); assert.strictEqual(r.status, 0, out(r)); assert.match(out(r), /aidev plugin is valid/); assert.match(out(r), /enforcement hook works/); assert.doesNotMatch(out(r), /✖/);
});
test('unsupported Node versions are rejected by setup.sh and doctor.sh; Node 20 is accepted with a warning', () => {
  const f = freshInstall(); const real = process.execPath;
  const stubNode = (v) => { fs.writeFileSync(path.join(f.bin, 'node'), `#!/bin/sh\n[ "$1" = "-v" ] && { echo ${v}; exit 0; }\nexec "${real}" "$@"\n`); fs.chmodSync(path.join(f.bin, 'node'), 0o755); };
  stubNode('v18.19.1'); let r = sh('scripts/setup.sh', f.dir, f.env); assert.notStrictEqual(r.status, 0); assert.match(out(r), /not supported/);
  r = sh('scripts/doctor.sh --offline', f.dir, f.env); assert.notStrictEqual(r.status, 0); assert.match(out(r), /not supported/);
  stubNode('v20.11.0'); r = sh('scripts/setup.sh', f.dir, f.env); assert.strictEqual(r.status, 0, out(r)); assert.match(out(r), /22 is recommended/);
});
test('old claude / git prerequisites are rejected', () => {
  const f = freshInstall(); fs.writeFileSync(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.0.5 (Claude Code)"\nexit 0\n');
  const r = sh('scripts/setup.sh', f.dir, f.env); assert.notStrictEqual(r.status, 0); assert.match(out(r), /Claude Code 1\.0\.5 is too old/);
});
test('dev.sh loads the hybrid plugin by absolute path and passes extra arguments, with no project loaded', () => {
  const f = freshInstall(); sh('scripts/setup.sh', f.dir, f.env);
  const r = sh('scripts/dev.sh --model sonnet', f.dir, f.env); assert.strictEqual(r.status, 0, out(r)); assert.match(out(r), /none yet: run \/aidev:onboard/);
  const args = fs.readFileSync(path.join(f.bin, 'claude.args'), 'utf8').trim().split(' ');
  assert.strictEqual(args[0], '--plugin-dir'); assert.strictEqual(fs.realpathSync(args[1]), fs.realpathSync(path.join(f.dir, 'plugin/aidev'))); assert.deepStrictEqual(args.slice(2), ['--model', 'sonnet']);
});
test('documentation: current commands exist, no personal paths or stale instructions', () => {
  const docs = ['README.md', 'START-HERE.md', 'CLAUDE.md', 'docs/HYBRID.md', 'plugin/aidev/.claude-plugin/plugin.json'].map((f) => [f, fs.readFileSync(path.join(REAL, f), 'utf8')]);
  for (const [f, t] of docs) { assert.doesNotMatch(t, /\/home\/(harshibr|suhel)|harshibr|ibrinfotech/i, f); }
  const skills = fs.readdirSync(path.join(REAL, 'plugin/aidev/skills'));
  for (const s of ['onboard', 'develop', 'test', 'review', 'release']) assert.ok(skills.includes(s), s);
  const all = docs.map(([, t]) => t).join('\n');
  for (const cmd of [...new Set([...all.matchAll(/\/aidev:([a-z]+)/g)].map((m) => m[1]))]) assert.ok(skills.includes(cmd), 'documented /aidev:' + cmd);
  for (const m of new Set([...all.matchAll(/node scripts\/aidev\.js ([a-z-]+)/g)].map((x) => x[1]))) assert.ok(cp.spawnSync('node', [path.join(REAL, 'scripts/aidev.js'), m, '--help'], { encoding: 'utf8', env: { ...process.env, AIDEV_ROOT: fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-x-')) } }).stderr.indexOf('aidev commands:') === -1, 'unknown command documented: ' + m);
  for (const m of new Set([...all.matchAll(/scripts\/([a-z-]+)\.sh/g)].map((x) => x[1]))) assert.ok(fs.existsSync(path.join(REAL, 'scripts', m + '.sh')), 'documented script ' + m);
  assert.doesNotMatch(readme(), /push to staging|move to production|push to both/); assert.ok(!fs.existsSync(path.join(REAL, 'docs/project-rules.md.backup')));
});
function readme() { return ['README.md', 'START-HERE.md', 'CLAUDE.md'].map((f) => fs.readFileSync(path.join(REAL, f), 'utf8')).join('\n'); }
test('every platform script and the entry points are executable', () => {
  for (const f of fs.readdirSync(path.join(REAL, 'scripts')).filter((x) => /\.sh$|^aidev.*\.js$|^select-tests\.js$/.test(x))) assert.ok(fs.statSync(path.join(REAL, 'scripts', f)).mode & 0o111, f);
});
