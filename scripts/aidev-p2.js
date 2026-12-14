// P2: approval usability and project-specific test helpers. Registered from aidev.js after aidev-p1.js.
//
//   aidev next                 what is required now, and the exact command (read-only; subagents may run it)
//   aidev approve              (no argument) find the ONE pending approval and present it; it still needs the typed phrase in a terminal.
//                              Nothing pending -> says so. More than one -> refuses to choose and lists the commands.
//   aidev helpers-render       validate an AI-proposed JSON definition and write templates/tests/helpers/data.js deterministically
//                              (the AI proposes VALUES; platform code writes the file; no model-written executable helper code)
//   aidev helpers-install      copy the helper templates a legacy project lacks (never overwrites)
//   aidev helpers-check        report the helper validation recorded by the last preflight (the validation itself runs in preflight)
//
// The approval itself is unchanged: hash-bound, typed in a real terminal (method "tty"). The helper files are part of the onboarding hash,
// so changing a helper invalidates the approval; an approved helper is protected from agents (hook, freeze-tests, gate item helpers_integrity).
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { fixFor, fourPart } = require('./aidev-classify.js');

const TEMPLATES = path.join(__dirname, '..', 'templates', 'tests', 'helpers'); // the platform's own copy
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const MARKERS = ['aidev-%', '%@example.test', '%@test.test'];
const SECRETISH = /(pass(word|wd)?|secret|token|api_?key|credential|auth|dsn|conn(ection)?|uri|url|host|port|server|cert|private)/i;

module.exports = function register(core) {
  const { C, X, ROOT, PROJECT, AIDEV, fail, readJSON, writeJSON, activeState, dirs, now, nextHint, onboardingHash, helpersDir, helpersEngine, helpersHashOf, HELPER_FILES, runScript, testsSubdir } = core;
  const cmd = (c) => `node scripts/aidev.js ${c}`;

  // ------------------------------------------------------------------ pending approvals
  X.pendingApprovals = () => {
    const out = [];
    if (fs.existsSync(path.join(PROJECT, '.git'))) {
      const ob = readJSON(path.join(AIDEV, 'onboarding.json'));
      if (!ob || ob.hash !== onboardingHash()) out.push({ kind: 'onboarding', what: ob ? 'the project commands or test helpers changed since you approved them' : 'the commands and test helpers onboarding derived from the project have not been reviewed', cmd: cmd('approve onboarding') });
    }
    const st = activeState();
    if (st && !st.blocked) { const m = (st.stage || '').match(/^awaiting_(spec|plan|final)_approval$/); if (m) out.push({ kind: m[1], what: `the ${m[1]} of task ${st.id} is waiting for you`, cmd: cmd(`approve ${m[1]}`) }); }
    return out;
  };

  C.next = (a) => {
    const st = activeState(); const pend = X.pendingApprovals(); const lines = [];
    const first = pend[0];
    if (!st) {
      if (!fs.existsSync(path.join(PROJECT, '.git'))) lines.push(['no project is loaded', 'scripts/start.sh <repository-url>']);
      else if (first) lines.push([`waiting for you: ${first.what}`, `${cmd('onboard-review')}   then   ${first.cmd}`]);
      else lines.push(['no task is active', cmd('init "<requirement>"')]);
    } else if (st.blocked) lines.push([`task ${st.id} is BLOCKED: ${st.blocked.reason}`, `${cmd('blocker')}   (report)   then, in your terminal:   ${cmd('unblock')}`]);
    else if (st.paused) lines.push([`task ${st.id} is paused: ${st.paused.reason}`, cmd('resume')]);
    else if (first && first.kind !== 'onboarding') lines.push([`waiting for you: ${first.what} (you type the phrase it shows; nobody else can)`, first.cmd]);
    else lines.push([`task ${st.id} [${st.mode}] at stage "${st.stage}": ${nextHint(st)}`, null]);
    if (a.json) { console.log(JSON.stringify({ task: st ? st.id : null, stage: st ? st.stage : null, action: lines[0][0], command: lines[0][1], pendingApprovals: pend }, null, 2)); return; }
    for (const [text, command] of lines) { console.log(`next: ${text}`); if (command) console.log(`  run:  ${command}`); }
    if (pend.length > 1) console.log(`${pend.length} approvals are pending (${pend.map((p) => p.kind).join(', ')}); "node scripts/aidev.js approve" will not choose between them. Pick one:\n${pend.map((p) => '  ' + p.cmd).join('\n')}`);
    else if (st && first && first.kind === 'onboarding') console.log(`  also waiting: ${first.what}: ${first.cmd}`);
  };

  const approveWithArg = C.approve;
  C.approve = async (a) => {
    if (a._[0]) return approveWithArg(a);
    if (a.attest) fail('"aidev approve" without a kind needs a terminal: an attestation must name what it approves (aidev approve <kind> --attest "...")');
    const pend = X.pendingApprovals();
    if (!pend.length) { console.log('Nothing is waiting for your approval.'); C.next({ _: [] }); return; }
    if (pend.length > 1) fail(`${pend.length} approvals are pending and I will not choose one for you:\n${pend.map((p) => `  - ${p.kind}: ${p.what}\n      ${p.cmd}`).join('\n')}\nRun the one you mean (each shows what it approves before you type anything).`);
    const p = pend[0];
    if (!process.stdin.isTTY || !process.stdout.isTTY) fail(`${p.kind} is pending, but approving needs a real terminal that a person types in.\n${fourPart('This shell is not a terminal.', 'Approvals are typed phrases bound to a hash; a pipe, an agent or a background job cannot type one.', 'Open the integrated terminal (VS Code task "AIDEV: approve pending") or any terminal.', p.cmd)}`);
    console.log(`Pending approval: ${p.kind} (${p.what})`);
    if (p.kind === 'onboarding') C['onboard-review']();
    return approveWithArg({ ...a, _: [p.kind] });
  };

  // ------------------------------------------------------------------ helpers: validate + render the declarative definition
  const validate = (j) => {
    const errs = []; const o = j && typeof j === 'object' && !Array.isArray(j) ? j : null;
    if (!o) return ['the proposal must be a JSON object'];
    const allowed = ['engine', 'database', 'collection', 'keyField', 'markers', 'seed'];
    for (const k of Object.keys(o)) if (!allowed.includes(k)) errs.push(`unknown field "${k}" (allowed: ${allowed.join(', ')}); no host, URL, credential or code fields exist in this format`);
    if (!['postgres', 'mongo'].includes(o.engine)) errs.push(`engine must be "postgres" or "mongo" (got ${JSON.stringify(o.engine)}); no other database is supported`);
    for (const k of ['database', 'collection', 'keyField']) if (typeof o[k] !== 'string' || !IDENT.test(o[k])) errs.push(`${k} must be a plain identifier (letters, digits, underscore), got ${JSON.stringify(o[k])}`);
    if (!Array.isArray(o.markers) || !o.markers.length) errs.push(`markers must be a non-empty list drawn from: ${MARKERS.join(', ')}`);
    else for (const m of o.markers) if (!MARKERS.includes(m)) errs.push(`marker ${JSON.stringify(m)} is not allowed: markers decide what cleanup deletes, so only ${MARKERS.join(' | ')} are accepted (no "%", no real domains)`);
    const like = (v, m) => new RegExp('^' + m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$').test(v);
    if (!Array.isArray(o.seed)) errs.push('seed must be a list (it may be empty)');
    else o.seed.slice(0, 50).forEach((row, i) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) { errs.push(`seed[${i}] must be an object`); return; }
      for (const [k, v] of Object.entries(row)) {
        if (!IDENT.test(k)) errs.push(`seed[${i}]: field name ${JSON.stringify(k)} is not a plain identifier`);
        else if (k !== o.keyField && SECRETISH.test(k)) errs.push(`seed[${i}]: field "${k}" looks like a secret or connection setting; synthetic rows carry no credentials (let the app's own registration create users)`);
        if (!['string', 'number', 'boolean'].includes(typeof v) || (typeof v === 'string' && (v.length > 200 || /[a-z]+:\/\//i.test(v)))) errs.push(`seed[${i}].${k}: only short plain values are allowed (no URLs)`);
      }
      const key = row[o.keyField];
      if (typeof key !== 'string') errs.push(`seed[${i}] has no ${o.keyField} value`);
      else if (Array.isArray(o.markers) && !o.markers.some((m) => MARKERS.includes(m) && like(key, m))) errs.push(`seed[${i}].${o.keyField} = ${JSON.stringify(key)} does not match a synthetic marker, so cleanup could not remove it`);
    });
    if (Array.isArray(o.seed) && o.seed.length > 50) errs.push('at most 50 seed rows');
    return errs;
  };
  const render = (j) => `// THE PROJECT-SPECIFIC DATA DEFINITION for seed and cleanup (PostgreSQL or MongoDB only).
// Written by "node scripts/aidev.js helpers-render" from a validated JSON proposal; reviewed by a human with the onboarding approval.
// It is DECLARATIVE: values only, no code. Do not edit by hand: a change invalidates the approval and fails the completion gate.
export const DATA = ${JSON.stringify({ engine: j.engine, database: j.database, collection: j.collection, keyField: j.keyField, markers: j.markers, seed: j.seed }, null, 2)};
`;
  X.helpersValidate = validate; X.helpersRender = render;

  C['helpers-render'] = (a) => {
    if (activeState() && !core.TERMINAL.has(activeState().stage)) fail(fourPart('A task is active.', 'Helpers are part of the onboarding approval; changing them during a task would invalidate it.', 'Finish or abort the task first.', cmd('abort')));
    const file = a.file || path.join(AIDEV, 'onboarding', 'helpers-proposal.json');
    if (!fs.existsSync(file)) fail(fourPart(`no proposal at ${file}`, 'onboarding has not produced one (or the project has no database to seed).', 'Write the JSON proposal (see docs/ONBOARDING.md) or re-run onboarding.', cmd('helpers-render --file <proposal.json>')));
    let j; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(fourPart('the proposal is not valid JSON', e.message, 'Fix the file.', cmd(`helpers-render --file ${file}`))); }
    const errs = validate(j);
    if (errs.length) fail(fourPart(`the proposal is not acceptable (${errs.length} problem${errs.length > 1 ? 's' : ''}):\n    - ${errs.join('\n    - ')}`, 'the helper format only allows plain identifiers, PostgreSQL/MongoDB and synthetic markers.', 'Correct the file.', cmd(`helpers-render --file ${file}`)));
    if (!fs.existsSync(path.join(PROJECT, '.git'))) fail('no project is loaded: run scripts/start.sh <repo> first');
    const dir = helpersDir(PROJECT); fs.mkdirSync(dir, { recursive: true });
    const tdir = TEMPLATES;
    for (const f of HELPER_FILES) { const dst = path.join(dir, f); if (!fs.existsSync(dst) && fs.existsSync(path.join(tdir, f))) fs.copyFileSync(path.join(tdir, f), dst); }
    fs.writeFileSync(path.join(dir, 'data.js'), render(j));
    console.log(`helpers rendered into ${path.relative(ROOT, dir)}/data.js (${j.engine}, table/collection ${j.collection}, ${j.seed.length} synthetic seed row(s)).`);
    console.log(`They are validated against a task-owned database in preflight; a human must review and approve them:\n  ${cmd('onboard-review')}\n  ${cmd('approve onboarding')}`);
  };

  C['helpers-install'] = () => {
    if (!fs.existsSync(path.join(PROJECT, '.git'))) fail('no project is loaded: run scripts/start.sh <repo> first');
    const dir = helpersDir(PROJECT); const tdir = TEMPLATES; const added = [];
    fs.mkdirSync(dir, { recursive: true });
    for (const f of HELPER_FILES) { const dst = path.join(dir, f); if (!fs.existsSync(dst) && fs.existsSync(path.join(tdir, f))) { fs.copyFileSync(path.join(tdir, f), dst); added.push(f); } }
    console.log(added.length ? `installed: ${added.join(', ')} (existing files were not touched)` : 'nothing to install: every helper file already exists (existing files are never overwritten)');
    console.log(`Next: describe your data (docs/ONBOARDING.md), then ${cmd('helpers-render --file <proposal.json>')}`);
  };

  C['helpers-check'] = () => {
    const eng = helpersEngine();
    if (!eng) { console.log('helpers: not configured (helpers/data.js has no engine). Nothing to validate. See docs/ONBOARDING.md to add PostgreSQL or MongoDB helpers.'); return; }
    const ob = readJSON(path.join(AIDEV, 'onboarding.json')); const approved = ob && ob.hash === onboardingHash();
    console.log(`helpers: ${eng}; contents hash ${helpersHashOf().slice(0, 8)}; onboarding approval: ${approved ? 'valid for these exact helper files' : 'NOT valid for the current files'}`);
    const st = activeState();
    if (!st) { console.log(`validation runs in the preflight of a task: ${cmd('init "<requirement>"')} then ${cmd('preflight')}`); return; }
    const pf = readJSON(path.join(dirs(st).evidence, 'preflight.json')); const step = pf && (pf.steps || []).find((s) => s.name === 'helpers');
    if (!step) { console.log(`not validated yet for task ${st.id}: ${cmd('preflight')}`); return; }
    console.log(`last validation: ${step.status}: ${step.detail}`);
    if (step.status === 'failed') { process.exitCode = 1; const f = fixFor(step.code); if (f) console.log(fourPart(f.what, f.why, f.todo, f.cmd).replace(/^/gm, '  ')); }
  };

  // ------------------------------------------------------------------ preflight step: run the helpers' self-test against the TASK stack
  X.helpersStep = (st, log) => {
    const d = dirs(st); const eng = helpersEngine(d.code);
    if (!eng) { log('helpers', 'skipped', 'no database helpers configured (helpers/data.js has no engine)'); return; }
    const script = path.join(helpersDir(d.code), 'selftest.js');
    if (!fs.existsSync(script)) { log('helpers', 'failed', 'helpers/selftest.js is missing from the worktree', { class: 'infrastructure', code: 'helpers_missing', text: 'HELPERS_MISSING selftest.js' }); return; }
    const r = runScript(st, 'task', ['node', script], 'helpers-selftest.log', {}, { timeoutS: 180 });
    const fails = (r.out.match(/^HELPERS_FAIL .*$/gm) || []);
    let sum = null; for (const l of r.out.split('\n').reverse()) { if (l.startsWith('{"ok"')) { try { sum = JSON.parse(l); } catch (e) { /* ignore */ } break; } }
    if (r.exit === 0 && sum && sum.ok) { const real = sum.checks.filter((c) => c.ok === true).length; const skipped = sum.checks.filter((c) => c.ok === 'skipped').map((c) => c.name);
      log('helpers', 'passed', `${eng} helpers validated against the task-owned database: ${real} checks passed${skipped.length ? ` (not applicable here: ${skipped.join(', ')})` : ''}`); return; }
    const text = fails.length ? fails.join('\n') : r.out.split('\n').slice(-12).join('\n');
    const c = core.classify(text);
    log('helpers', 'failed', (fails[0] || text.split('\n').pop() || 'the helper self-test failed').slice(0, 300), { class: 'infrastructure', code: c.code.startsWith('helpers_') ? c.code : 'helpers_isolation', text });
  };
};
