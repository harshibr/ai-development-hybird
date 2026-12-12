#!/usr/bin/env node
// Dependency detection and installation for nested Node packages (frontend/, backend/, tests/, monorepo workspaces).
//
//   node scripts/aidev-deps.js plan    <dir>            print what would run (JSON)
//   node scripts/aidev-deps.js install <dir> [--force]  install every package that declares dependencies
//
// Rules (a pure planner, unit tested):
//   * every package.json that declares dependencies needs its own node_modules, unless it is a member of a workspace
//     (root "workspaces" field or pnpm-workspace.yaml): then ONE install at the workspace root covers it
//   * the package manager comes from the lockfile next to the manifest (pnpm-lock.yaml, yarn.lock, package-lock.json,
//     bun.lockb), then the "packageManager" field, then npm; lockfile present -> frozen/ci install, none -> plain install
//   * a manifest that declares no dependencies is skipped; node_modules / .git / build output folders are never scanned
// Nothing here runs project scripts of our own choosing: it runs the package manager's install, like INSTALL_CMD did.
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'coverage', 'playwright-report', 'test-results', '.turbo', '.cache']);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function listManifests(root, depth = 4) {
  const out = [];
  const walk = (dir, d) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((e) => e.isFile() && e.name === 'package.json')) out.push(path.relative(root, dir) || '.');
    if (d >= depth) return;
    for (const e of ents) if (e.isDirectory() && !SKIP_DIR.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), d + 1);
  };
  walk(root, 0);
  return out.sort();
}
const readPkg = (root, rel) => { try { return JSON.parse(fs.readFileSync(path.join(root, rel, 'package.json'), 'utf8')); } catch (e) { return null; } };
const declaresDeps = (p) => !!p && ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some((k) => p[k] && Object.keys(p[k]).length);

function managerOf(root, rel, pkg) {
  const has = (f) => fs.existsSync(path.join(root, rel, f));
  if (has('pnpm-lock.yaml')) return { name: 'pnpm', lock: true };
  if (has('yarn.lock')) return { name: 'yarn', lock: true };
  if (has('bun.lockb') || has('bun.lock')) return { name: 'bun', lock: true };
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return { name: 'npm', lock: true };
  const pm = pkg && typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  return { name: ['pnpm', 'yarn', 'bun'].includes(pm) ? pm : 'npm', lock: false };
}

function commandFor(mgr) {
  switch (mgr.name) {
    case 'pnpm': return mgr.lock ? ['pnpm', 'install', '--frozen-lockfile'] : ['pnpm', 'install'];
    case 'yarn': return mgr.lock ? ['yarn', 'install', '--frozen-lockfile'] : ['yarn', 'install'];
    case 'bun': return mgr.lock ? ['bun', 'install', '--frozen-lockfile'] : ['bun', 'install'];
    default: return mgr.lock ? ['npm', 'ci', '--no-audit', '--no-fund'] : ['npm', 'install', '--no-audit', '--no-fund'];
  }
}

// workspace member globs declared by a root: package.json "workspaces" (array or {packages}) or pnpm-workspace.yaml
function workspaceGlobs(root, rel, pkg) {
  const g = [];
  if (pkg && pkg.workspaces) g.push(...(Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces.packages || []));
  try {
    const y = fs.readFileSync(path.join(root, rel, 'pnpm-workspace.yaml'), 'utf8');
    for (const m of y.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm)) g.push(m[1]);
  } catch (e) { /* none */ }
  return g.filter((x) => !x.startsWith('!'));
}
const globToRe = (g) => new RegExp('^' + g.replace(/^\.\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');

// -> { installs: [{dir, manager, cmd, covers:[dirs]}], skipped: [{dir, reason}] }
function plan(root) {
  const dirs = listManifests(root); const pk = {}; for (const d of dirs) pk[d] = readPkg(root, d);
  const roots = []; const member = new Map(); // member dir -> workspace root
  for (const d of dirs) {
    const globs = workspaceGlobs(root, d, pk[d]); if (!globs.length) continue;
    const res = globs.map(globToRe);
    for (const m of dirs) { if (m === d) continue; const relm = d === '.' ? m : path.relative(d, m); if (!relm.startsWith('..') && res.some((r) => r.test(relm))) member.set(m, d); }
    roots.push(d);
  }
  const installs = []; const skipped = [];
  for (const d of dirs) {
    const p = pk[d];
    if (!p) { skipped.push({ dir: d, reason: 'package.json is not valid JSON' }); continue; }
    if (member.has(d)) { skipped.push({ dir: d, reason: `workspace member of ${member.get(d)} (installed from the workspace root)` }); continue; }
    const isRoot = roots.includes(d);
    if (!declaresDeps(p) && !isRoot) { skipped.push({ dir: d, reason: 'declares no dependencies' }); continue; }
    const mgr = managerOf(root, d, p);
    // a workspace member has no lockfile of its own: the root's lockfile decides (handled because members are skipped)
    installs.push({ dir: d, manager: mgr.name, frozen: mgr.lock, cmd: commandFor(mgr), covers: isRoot ? [d, ...[...member].filter(([, r]) => r === d).map(([m]) => m)] : [d] });
  }
  return { installs, skipped };
}

// Everything an install depends on: manifests + lockfiles of the planned folders + the commands. Same idea as app.sh's fingerprint.
function fingerprint(root, pl) {
  const parts = [];
  for (const i of pl.installs) {
    parts.push(i.dir + ' ' + i.cmd.join(' '));
    for (const f of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'pnpm-workspace.yaml']) {
      try { parts.push(`${i.dir}/${f} ${sha(fs.readFileSync(path.join(root, i.dir, f)))}`); } catch (e) { /* absent */ }
    }
  }
  return sha(parts.join('\n'));
}
const present = (root, pl) => pl.installs.every((i) => i.covers.every((c) => { const p = readPkg(root, c); return !declaresDeps(p) || fs.existsSync(path.join(root, i.dir, 'node_modules')); }));

// Run the plan. env: environment for the child (PATH extended with an installed manager if needed). Returns {ok, steps[]}.
function install(root, opts = {}) {
  const pl = plan(root); const steps = [];
  const fp = fingerprint(root, pl); const tmark = opts.marker || path.join(opts.runDir || root, 'deps.hash');
  if (!opts.force && present(root, pl) && fs.existsSync(tmark) && fs.readFileSync(tmark, 'utf8') === fp) return { ok: true, cached: true, plan: pl, steps };
  for (const i of pl.installs) {
    const t0 = Date.now(); const cwd = path.join(root, i.dir);
    const missing = cp.spawnSync(i.cmd[0], ['--version'], { encoding: 'utf8', env: opts.env || process.env });
    if (missing.error || missing.status !== 0) { steps.push({ dir: i.dir, cmd: i.cmd.join(' '), ok: false, exit: 127, out: `${i.cmd[0]} is not installed (needed for ${i.dir}: its lockfile is a ${i.manager} one)` }); return { ok: false, plan: pl, steps }; }
    const r = cp.spawnSync(i.cmd[0], i.cmd.slice(1), { cwd, env: opts.env || process.env, encoding: 'utf8', timeout: (opts.timeoutS || 900) * 1000, maxBuffer: 64 * 1024 * 1024 });
    const out = (r.stdout || '') + (r.stderr || '');
    steps.push({ dir: i.dir, cmd: i.cmd.join(' '), ok: r.status === 0, exit: r.status == null ? (r.signal ? 124 : -1) : r.status, ms: Date.now() - t0, out: out.split('\n').slice(-25).join('\n') });
    if (r.status !== 0) return { ok: false, plan: pl, steps };
  }
  try { fs.mkdirSync(path.dirname(tmark), { recursive: true }); fs.writeFileSync(tmark, fp); } catch (e) { /* cache only */ }
  return { ok: true, cached: false, plan: pl, steps };
}

module.exports = { plan, install, fingerprint, listManifests, managerOf, commandFor, workspaceGlobs, declaresDeps, present };

if (require.main === module) {
  const [cmd, dir, ...rest] = process.argv.slice(2);
  if (!['plan', 'install'].includes(cmd) || !dir) { console.error('usage: aidev-deps.js plan|install <dir> [--force] [--run-dir <dir>]'); process.exit(2); }
  const root = path.resolve(dir);
  if (cmd === 'plan') { console.log(JSON.stringify(plan(root), null, 2)); process.exit(0); }
  const ri = rest.indexOf('--run-dir');
  const r = install(root, { force: rest.includes('--force'), runDir: ri >= 0 ? rest[ri + 1] : undefined, timeoutS: Number(process.env.AIDEV_DEPS_TIMEOUT_S || 900) });
  if (!r.plan.installs.length) console.log('no Node packages with dependencies found');
  for (const i of r.plan.installs) console.log(`  ${i.dir}: ${i.cmd.join(' ')}${i.covers.length > 1 ? ' (workspace: ' + i.covers.join(', ') + ')' : ''}`);
  for (const s of r.plan.skipped) console.log(`  skipped ${s.dir}: ${s.reason}`);
  if (r.cached) console.log('dependencies unchanged since the last install (cached)');
  for (const s of r.steps) if (!s.ok) { console.error(`install failed in ${s.dir}: ${s.cmd} (exit ${s.exit})\n${s.out}`); }
  process.exit(r.ok ? 0 : 1);
}
