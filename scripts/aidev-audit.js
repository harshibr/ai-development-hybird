#!/usr/bin/env node
// Dependency advisories as DATA, so "already there" can be told apart from "introduced by this task".
//
//   node scripts/aidev-audit.js scan  <dir> [--out file.json] [--commit <sha>]   audit every Node manifest with a lockfile
//   node scripts/aidev-audit.js check <dir> --baseline file.json                  fail only on NEW high/critical advisories
//   node scripts/aidev-audit.js debt  <baseline.json> [--approved <debt.json>]    what is pre-existing and is it approved?
//
// Scope and strictness are the same as scripts/security-check.sh: `npm audit --omit=dev`, high and critical block.
// What is new here: each advisory is recorded with a stable key (folder | advisory id | package), so a baseline taken on the
// ORIGINAL commit can be compared with the task's result. Nothing is ever waived here: pre-existing debt is reported as
// debt (never "clean"), a new high/critical advisory is a failure, an audit that could not run is "skipped", not "passed".
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const BLOCKING = new Set(['high', 'critical']);
const NETWORK = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET|network|audit endpoint returned an error|ENOAUDIT|getaddrinfo|fetch failed/i;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function manifests(root) {
  const out = [];
  const walk = (dir) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    if (ents.some((e) => e.isFile() && e.name === 'package.json')) out.push(path.relative(root, dir) || '.');
    for (const e of ents) if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(path.join(dir, e.name));
  };
  walk(root);
  return out.sort();
}
const hasDeps = (pj) => { try { const p = JSON.parse(fs.readFileSync(pj, 'utf8')); return Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.optionalDependencies }).length > 0; } catch (e) { return true; } };

// `npm audit --json` -> [{id, package, severity, title, url}]. Each advisory object appears under its own package ("via" objects);
// string entries in "via" only point at other packages and add nothing new.
function advisoriesFrom(json, dir) {
  const out = new Map();
  for (const [name, v] of Object.entries((json && json.vulnerabilities) || {})) {
    for (const via of v.via || []) {
      if (!via || typeof via !== 'object') continue;
      const url = String(via.url || ''); const m = url.match(/(GHSA-[0-9a-z-]+)/i);
      const id = m ? m[1] : (via.source != null ? `npm:${via.source}` : `${name}:${via.title || 'unknown'}`);
      const a = { dir, id, package: via.name || name, severity: String(via.severity || v.severity || 'unknown').toLowerCase(), title: via.title || '', url };
      a.key = `${dir}|${id}|${a.package}`;
      out.set(a.key, a);
    }
  }
  return [...out.values()];
}

function scan(root, opts = {}) {
  const res = { schema: 1, at: new Date().toISOString(), commit: opts.commit || null, tool: 'npm audit --omit=dev', manifests: [], advisories: [] };
  for (const dir of manifests(root)) {
    const pj = path.join(root, dir, 'package.json');
    if (!hasDeps(pj)) { res.manifests.push({ dir, status: 'nothing_to_audit' }); continue; }
    if (!fs.existsSync(path.join(root, dir, 'package-lock.json'))) { res.manifests.push({ dir, status: 'skipped', reason: 'package.json without package-lock.json' }); continue; }
    const r = cp.spawnSync('npm', ['audit', '--omit=dev', '--json'], { cwd: path.join(root, dir), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: (Number(process.env.AIDEV_AUDIT_TIMEOUT_S) || 180) * 1000 });
    const out = (r.stdout || '') + (r.stderr || '');
    let j = null; try { j = JSON.parse(r.stdout); } catch (e) { /* not json */ }
    if (r.error || !j || j.error || (r.status !== 0 && !j.vulnerabilities && NETWORK.test(out))) { res.manifests.push({ dir, status: 'skipped', reason: NETWORK.test(out) ? 'registry not reachable' : (j && j.error && j.error.summary) || 'npm audit gave no result' }); continue; }
    const adv = advisoriesFrom(j, dir); res.advisories.push(...adv);
    res.manifests.push({ dir, status: 'ran', advisories: adv.length });
  }
  const norm = (m) => (m.status === 'nothing_to_audit' ? 'nothing' : m.status);
  res.ran = res.manifests.filter((m) => norm(m) === 'ran').length;
  res.skipped = res.manifests.filter((m) => norm(m) === 'skipped').length;
  res.complete = res.skipped === 0;
  res.blockingKeys = res.advisories.filter((a) => BLOCKING.has(a.severity)).map((a) => a.key).sort();
  res.hash = sha(res.blockingKeys.join('\n'));
  return res;
}

// baseline = scan of the original commit; current = scan of the task result
function compare(baseline, current) {
  const had = new Set((baseline.advisories || []).map((a) => a.key));
  const now = current.advisories || [];
  const blocking = now.filter((a) => BLOCKING.has(a.severity));
  const added = blocking.filter((a) => !had.has(a.key));
  const preExisting = blocking.filter((a) => had.has(a.key));
  const nowKeys = new Set(now.map((a) => a.key));
  const fixed = (baseline.advisories || []).filter((a) => BLOCKING.has(a.severity) && !nowKeys.has(a.key));
  return { new: added, preExisting, fixed };
}

// Pre-existing blocking advisories that nobody has approved yet. approved = { keys: [...] } or null.
function unapprovedDebt(baseline, approved) {
  const ok = new Set((approved && approved.keys) || []);
  const debt = (baseline.advisories || []).filter((a) => BLOCKING.has(a.severity));
  return { debt, unapproved: debt.filter((a) => !ok.has(a.key)) };
}

const count = (list, sev) => list.filter((a) => a.severity === sev).length;
const brief = (list) => `${count(list, 'critical')} critical, ${count(list, 'high')} high`;

module.exports = { scan, compare, unapprovedDebt, advisoriesFrom, manifests, BLOCKING, brief };

if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  const pos = rest.filter((x, i) => !x.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--')));
  const dir = path.resolve(pos[0] || '.');
  if (cmd === 'scan') {
    const r = scan(dir, { commit: opt('--commit') });
    if (opt('--out')) fs.writeFileSync(opt('--out'), JSON.stringify(r, null, 2));
    console.log(`audit: ${r.ran} manifest(s) audited, ${r.skipped} skipped, ${r.advisories.length} advisories (${brief(r.advisories.filter((a) => BLOCKING.has(a.severity)))} blocking)`);
    for (const m of r.manifests.filter((x) => x.status === 'skipped')) console.log(`  skipped ${m.dir}: ${m.reason}`);
    process.exit(0);
  }
  if (cmd === 'check') {
    const bf = opt('--baseline'); if (!bf) { console.error('check needs --baseline <file>'); process.exit(2); }
    const base = JSON.parse(fs.readFileSync(bf, 'utf8')); const cur = scan(dir);
    const c = compare(base, cur);
    for (const m of cur.manifests) { if (m.status === 'ran') console.log(`✔ npm audit ${m.dir}: audited`); else if (m.status === 'skipped') console.log(`! npm audit ${m.dir}: SKIPPED (${m.reason})`); }
    for (const a of c.new) console.log(`! NEW ${a.severity} advisory introduced by this task (REAL FINDING, not a skip): ${a.package} ${a.id} in ${a.dir}${a.title ? ' - ' + a.title : ''}`);
    if (c.preExisting.length) console.log(`! ${c.preExisting.length} pre-existing high/critical advisories (${brief(c.preExisting)}) were already in the original commit: reported as security debt, NOT clean`);
    if (c.fixed.length) console.log(`✔ ${c.fixed.length} pre-existing advisories no longer present`);
    console.log(`AUDIT_RESULT ran=${cur.ran} skipped=${cur.skipped} new=${c.new.length} preexisting=${c.preExisting.length}`);
    process.exit(c.new.length ? 1 : 0);
  }
  if (cmd === 'debt') {
    const base = JSON.parse(fs.readFileSync(dir, 'utf8')); const ap = opt('--approved') && fs.existsSync(opt('--approved')) ? JSON.parse(fs.readFileSync(opt('--approved'), 'utf8')) : null;
    const d = unapprovedDebt(base, ap);
    console.log(`pre-existing: ${brief(d.debt)}; unapproved: ${d.unapproved.length}`);
    process.exit(d.unapproved.length ? 1 : 0);
  }
  console.error('usage: aidev-audit.js scan <dir> [--out f] | check <dir> --baseline f | debt <baseline.json> [--approved f]');
  process.exit(2);
}
