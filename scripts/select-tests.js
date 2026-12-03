#!/usr/bin/env node
// Decide which test files are "related" to what changed. Used by scripts/run-tests.sh (related).
//   node select-tests.js <project-dir> <tests-subdir> [--scope mod1,mod2]
// It reads the REAL list of changed files from git (never what Claude says it changed) and the project's map
// <tests-subdir>/modules.json. Output is simple KEY=VALUE lines:
//   MODE=all|sel      all = run EVERYTHING (unknown or shared file, bad or missing map)
//   WHY=...           one line, the reason
//   NOTE=...          a warning for the developer (repeatable)
//   MODULE=name       a module that is tested (repeatable)
//   TEST=api/x.spec.js a test file to run, relative to the tests folder (repeatable)
// The rule is: when unsure, run MORE tests, never fewer.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [dir, sub = 'tests', ...rest] = process.argv.slice(2);
let scope = [];
let checkLinks = false;   // --check-links: only report links the code shows but the map lacks (used by the integrity gate)
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--scope') scope = (rest[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (rest[i] === '--check-links') checkLinks = true;
}
if (!dir) { console.error('usage: select-tests.js <project-dir> <tests-subdir> [--scope a,b]'); process.exit(2); }

const out = [];
const say = (k, v) => out.push(`${k}=${String(v).replace(/\n/g, ' ')}`);
const done = (mode, why) => { say('MODE', mode); say('WHY', why); console.log(out.join('\n')); process.exit(0); };

const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
let changed;
try {
  changed = [...new Set([...git(['diff', '--name-only', 'HEAD']).split('\n'), ...git(['ls-files', '--others', '--exclude-standard']).split('\n')])].filter(Boolean);
} catch (e) { done('all', 'cannot read the changed files from git'); }

const mapFile = path.join(dir, sub, 'modules.json');
if (!fs.existsSync(mapFile)) done('all', `no ${sub}/modules.json yet`);
let map;
try { map = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch (e) { done('all', `${sub}/modules.json is not valid JSON`); }

const modules = map.modules || {};
const shared = map.shared || [];
const ignore = map.ignore || [];   // files that never need browser/API tests (e.g. the project's own unit tests: they always run)
const always = map.always || [];
const under = (f, p) => { p = p.replace(/\/+$/, ''); return f === p || f.startsWith(p + '/'); };
const modulesOf = (f) => Object.keys(modules).filter((n) => (modules[n].files || []).some((p) => under(f, p)));
const isDoc = (f) => /\.md$/i.test(f) || under(f, 'docs');

// LINKS FROM THE REAL CODE: if a file of module A imports a file of module B, then A needs B, whatever the map says.
// (JavaScript/TypeScript: require('./x'), import ... from './x', import './x', import('./x'). Other languages: the map's 'needs' only.)
const CODE = /\.(m?[jt]sx?|cjs)$/;
const EXTS = ['', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'];
const relPath = (p) => path.relative(dir, p).split(path.sep).join('/');
const walk = (p, acc) => {
  let st; try { st = fs.statSync(path.join(dir, p)); } catch (e) { return acc; }
  if (st.isDirectory()) { if (!/(^|\/)(node_modules|\.git|dist|build)$/.test(p)) for (const n of fs.readdirSync(path.join(dir, p))) walk(p ? `${p}/${n}` : n, acc); }
  else if (CODE.test(p)) acc.push(p);
  return acc;
};
const detected = {};   // module -> { otherModule: 'file imports file' }
for (const [name, m] of Object.entries(modules)) {
  for (const f of [...new Set((m.files || []).flatMap((p) => walk(p.replace(/\/+$/, ''), [])))]) {
    let src; try { src = fs.readFileSync(path.join(dir, f), 'utf8'); } catch (e) { continue; }
    const specs = [];
    for (const re of [/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g, /\bimport\s*(?:[^'"()]*?\sfrom\s*)?['"]([^'"]+)['"]/g, /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g]) { let x; while ((x = re.exec(src))) specs.push(x[1]); }
    for (const s of specs) {
      if (!s.startsWith('.')) continue;                                   // packages are not our modules
      const base = path.join(path.dirname(path.join(dir, f)), s);
      const hitFile = EXTS.map((e) => base + e).find((c) => { try { return fs.statSync(c).isFile(); } catch (e) { return false; } });
      if (!hitFile) continue;
      const target = relPath(hitFile);
      if (ignore.some((p) => under(target, p)) || shared.some((p) => under(target, p))) continue;
      for (const other of modulesOf(target)) if (other !== name) (detected[name] = detected[name] || {})[other] = `${f} imports ${target}`;
    }
  }
}
const mapNeeds = (n) => (modules[n] && modules[n].needs) || [];
const missingLinks = [];
for (const [a, bs] of Object.entries(detected)) for (const [b, why] of Object.entries(bs)) if (!mapNeeds(a).includes(b)) missingLinks.push({ a, b, why });
if (checkLinks) {
  for (const l of missingLinks) say('MISSING', `module '${l.a}' needs '${l.b}' (${l.why}): add "${l.b}" to the 'needs' of '${l.a}' in ${sub}/modules.json`);
  done('sel', missingLinks.length ? `${missingLinks.length} link(s) missing from the map` : 'the map has every link the code shows');
}
for (const l of missingLinks) say('NOTE', `the code shows a link the map lacks: '${l.a}' needs '${l.b}' (${l.why}); it is tested anyway, add it to the map`);

// 1. sanity: the map must point at real files, otherwise it silently selects nothing
for (const [n, m] of Object.entries(modules)) {
  for (const t of m.tests || []) if (!fs.existsSync(path.join(dir, sub, t))) say('NOTE', `module '${n}' lists a test that does not exist: ${t}`);
  for (const d of m.needs || []) if (!modules[d]) say('NOTE', `module '${n}' needs '${d}', which is not in the map`);
}

// 2. what changed
const tests = new Set(always);
const hit = new Set();
const outside = [];
const unmapped = [];
let reason = null;
// The map changing is NORMAL (every new test is added to it), so only a change that is more than additions makes us run everything:
// something removed or moved, or the 'ignore' list grew (that list can hide files from the tests). A brand-new map also runs everything once.
const subset = (a, b) => (a || []).every((x) => (b || []).includes(x));
const growthOnly = (o, n) => {
  if (!subset(o.always, n.always) || !subset(o.shared, n.shared) || !subset(n.ignore, o.ignore)) return false;   // ignore may not grow
  for (const [k, m] of Object.entries(o.modules || {})) {
    const x = (n.modules || {})[k];
    if (!x || !subset(m.files, x.files) || !subset(m.tests, x.tests) || !subset(m.needs, x.needs)) return false;
  }
  return true;
};
let mapReason = null;
if (changed.includes(`${sub}/modules.json`)) {
  let old = null;
  try { old = JSON.parse(git(['show', `HEAD:${sub}/modules.json`])); } catch (e) { /* no committed map yet */ }
  if (!old) mapReason = `the test map is new (${sub}/modules.json)`;
  else if (!growthOnly(old, map)) mapReason = `the test map changed by more than additions (${sub}/modules.json)`;
}
for (const f of changed) {
  if (f === `${sub}/modules.json`) continue;   // judged once, above
  if (under(f, sub) && /\.spec\.js$/.test(f)) {            // a test that was added or changed: always run it
    const rel = f.slice(sub.length + 1);
    tests.add(rel);
    if (!Object.values(modules).some((m) => (m.tests || []).includes(rel)) && !always.includes(rel)) say('NOTE', `new or changed test is in no module: ${rel} (add it to ${sub}/modules.json)`);
    continue;
  }
  if (ignore.some((p) => under(f, p))) continue;
  if (shared.some((p) => under(f, p))) { reason = reason || `shared file changed: ${f}`; continue; }   // keep looking: the scope report must list every file
  const ms = modulesOf(f);
  if (ms.length) { ms.forEach((m) => hit.add(m)); if (scope.length && !ms.some((m) => scope.includes(m))) outside.push(f); continue; }
  if (isDoc(f)) continue;
  unmapped.push(f);
}
if (mapReason) reason = reason || mapReason;
if (!reason && unmapped.length) reason = `file in no module: ${unmapped[0]}${unmapped.length > 1 ? ` (+${unmapped.length - 1} more)` : ''}`;
if (reason) {
  for (const f of outside) say('NOTE', `changed OUTSIDE the agreed module (${scope.join(', ')}): ${f} -> belongs to ${modulesOf(f).join(', ')}`);
  done('all', reason);
}

// 3. related modules: what a changed module NEEDS, and what NEEDS it (both directions, all the way)
const needs = (n) => [...new Set([...(modules[n].needs || []), ...Object.keys(detected[n] || {})])];   // map + what the code shows
const closure = (start, next) => { const seen = new Set(start); const q = [...start]; while (q.length) { for (const x of next(q.shift())) if (modules[x] && !seen.has(x)) { seen.add(x); q.push(x); } } return seen; };
const dependents = (n) => Object.keys(modules).filter((m) => needs(m).includes(n));
const upstream = closure([...hit], needs);
const downstream = closure([...hit], dependents);
const impact = new Set([...hit, ...upstream, ...downstream]);
for (const n of impact) (modules[n].tests || []).forEach((t) => tests.add(t));

for (const f of outside) say('NOTE', `changed OUTSIDE the agreed module (${scope.join(', ')}): ${f} -> belongs to ${modulesOf(f).join(', ')}; its related tests run too`);
for (const n of [...impact].sort()) say('MODULE', n + (hit.has(n) ? ' (changed)' : upstream.has(n) && !downstream.has(n) ? ' (needed by a changed module)' : ' (uses a changed module)'));
for (const t of [...tests].sort()) say('TEST', t);
done('sel', hit.size ? `changed: ${[...hit].sort().join(', ')}` : changed.length ? 'only tests/docs changed' : 'no changes');
