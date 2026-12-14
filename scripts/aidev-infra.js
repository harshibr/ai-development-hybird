// P0 reliability layer, registered by scripts/aidev.js (same pattern as aidev-release.js).
//
//   aidev preflight            prove the machine and the runtime BEFORE any tester starts (database, API, frontend, ports,
//                              task/baseline isolation, dependencies, early dependency audit). Bounded retries, then it stops.
//   aidev deps [dir]           install every nested Node package with the right package manager (monorepo aware)
//   aidev tools                where PostgreSQL / MongoDB tools were found (PATH is only ever appended to)
//   aidev security-baseline    audit the loaded project once (onboarding): pre-existing advisories are recorded as DEBT
//   aidev approve security-debt   a human, typed in a terminal, accepts that debt for LOCAL development only
//
// Failure handling shared with baseline-verify and verify: every failure is classified (infrastructure / application / test /
// security), repeated identical failures stop the task automatically, and infrastructure problems never go back to the tester.
// Nothing here weakens a gate: a new high/critical advisory still blocks, staging keeps the original strict audit, nothing is waived.
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const net = require('net');
const http = require('http');
const { classify, OWNER } = require('./aidev-classify.js');
const audit = require('./aidev-audit.js');

module.exports = function register(core) {
  const { fixFor, fourPart } = require('./aidev-classify.js');
  const { C, X, ROOT, PROJECT, AIDEV, fail, readJSON, writeJSON, dirs, taskDir, activeState, saveState, now, sha, effectiveConfig, taskEnv, runScript, cleanBaseline, beginRun, endRun, allocPorts, portsOf, freePort, isolationProblems, preflightFingerprint, usesBackend, recordApproval, git } = core;

  const num = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  const LIMITS = () => ({ same: num('AIDEV_SAME_FAILURE_MAX', 3), infraSame: num('AIDEV_INFRA_SAME', 2), infraTotal: num('AIDEV_INFRA_TOTAL', 6), retries: num('AIDEV_INFRA_RETRIES', 1) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const TOOLS_SH = path.join(ROOT, 'scripts', 'tools.sh');
  const BASELINE_FILE = path.join(AIDEV, 'security-baseline.json');
  const DEBT_FILE = path.join(AIDEV, 'security-debt.json');

  // ------------------------------------------------------------------ bounded failures
  // One entry per step in st.rounds: the signature of the last failure and how many times in a row it happened.
  // Infrastructure (and unrecognised) failures stop sooner than the others and have an overall budget, so nothing loops for hours.
  X.roundFailed = (st, step, text, meta = {}) => {
    const c = meta.precomputed || classify(text); const L = LIMITS();
    const infra = c.class === 'infrastructure' || c.class === 'unknown';
    st.rounds = st.rounds || {}; st.infra = st.infra || { failures: [] };
    const prev = st.rounds[step]; const n = prev && prev.sig === c.signature ? prev.n + 1 : 1;
    st.rounds[step] = { sig: c.signature, n, at: now() };
    if (infra) st.infra.failures.push({ at: now(), step, code: c.code, sig: c.signature });
    const limit = infra ? L.infraSame : L.same;
    const overall = infra && st.infra.failures.length >= L.infraTotal;
    const stop = n >= limit || overall;
    if (stop && !st.blocked) {
      st.blocked = { auto: true, infra, at: now(), from: st.stage, reason: `STOPPED AUTOMATICALLY: the same ${c.class} failure (${c.code}) happened ${n} time(s) in "${step}"${overall ? ` and ${st.infra.failures.length} infrastructure failures were recorded in this task` : ''}. ${OWNER[c.class]}. A human fixes the cause, then runs "node scripts/aidev.js unblock" in a terminal.` };
    }
    saveState(st, { event: stop ? 'auto-blocked' : 'failure', step, class: c.class, code: c.code, count: n });
    if (stop && st.blocked && X.onBlock) X.onBlock(st, { code: c.code, class: c.class });
    return { stop, classification: c, count: n, limit, infra };
  };
  X.roundOk = (st, step) => { if (st.rounds && st.rounds[step]) { delete st.rounds[step]; saveState(st); } };
  X.explain = (st, res, step) => {
    const c = res.classification;
    console.log(`  failure class: ${c.class} (${c.code}), occurrence ${res.count} of ${res.limit} allowed`);
    console.log(`  ${c.hint}`);
    { const f = fixFor(c.code); if (f) fourPart(f.what, f.why, f.todo, f.cmd).split('\n').forEach((l) => console.log('  ' + l)); }
    console.log(`  who fixes it: ${OWNER[c.class]}`);
    if (res.stop) console.log(`  >>> ${st.blocked.reason}`);
    else if (c.class === 'infrastructure') console.log('  next: node scripts/aidev.js preflight   (do not reopen tests; this is not a test problem)');
    else if (c.class === 'unknown') console.log('  next: read the log named above before deciding who fixes it. Unrecognised failures count toward the automatic stop.');
  };
  X.stopDb = (runDir) => { try { cp.spawnSync('bash', [TOOLS_SH, 'stopdb', path.join(runDir, 'db')], { encoding: 'utf8' }); } catch (e) { /* best effort */ } };

  // ------------------------------------------------------------------ security baseline and approved debt
  const approvedDebt = () => readJSON(DEBT_FILE) || null;
  X.securityBaselineFile = (st) => {
    const f = path.join(dirs(st).evidence, 'security-baseline.json'); const b = readJSON(f);
    return b && b.complete && b.commit === st.baseSha ? f : null; // an incomplete baseline would make every old advisory look new: keep the strict audit instead
  };
  X.showDebt = () => {
    const b = readJSON(BASELINE_FILE); if (!b) { console.log('\nSecurity baseline: not recorded yet (node scripts/aidev.js security-baseline).'); return; }
    const d = audit.unapprovedDebt(b, approvedDebt());
    console.log(`\nSecurity baseline of the loaded project (commit ${(b.commit || '').slice(0, 8)}): ${audit.brief(d.debt)} PRE-EXISTING high/critical dependency advisories${b.complete ? '' : ' (audit INCOMPLETE: ' + b.manifests.filter((m) => m.status === 'skipped').map((m) => m.dir).join(', ') + ' not audited)'}`);
    if (d.debt.length) console.log(d.unapproved.length ? `  NOT approved as local debt. To let local development proceed, a human runs: node scripts/aidev.js approve security-debt\n  (tasks are then still reported as NOT security-clean and NOT release-ready; new advisories still block)` : '  approved as local security debt (tasks stay NOT security-clean / NOT release-ready)');
  };
  C['security-baseline'] = () => {
    if (!fs.existsSync(path.join(PROJECT, '.git'))) fail('No project loaded.');
    const head = git(PROJECT, ['rev-parse', 'HEAD']); const r = audit.scan(PROJECT, { commit: head });
    writeJSON(BASELINE_FILE, r);
    console.log(`security baseline: ${r.ran} manifest(s) audited, ${r.skipped} skipped; ${audit.brief(r.advisories.filter((a) => audit.BLOCKING.has(a.severity)))} pre-existing`);
    X.showDebt(); if (!r.complete) process.exitCode = 0;
  };
  X.approveDebt = async (a) => {
    if (a.attest) fail('security debt can only be approved by a human typing it in a terminal (no --attest)');
    const st = activeState(); const tf = st ? path.join(dirs(st).evidence, 'security-baseline.json') : null;
    const b = (tf && readJSON(tf)) || readJSON(BASELINE_FILE) || fail('no security baseline yet: run "node scripts/aidev.js security-baseline" (or the preflight) first');
    const debt = b.advisories.filter((x) => audit.BLOCKING.has(x.severity)); if (!debt.length) { console.log('no pre-existing high/critical advisories: nothing to approve'); return; }
    const old = approvedDebt(); const keys = [...new Set([...(old ? old.keys : []), ...debt.map((x) => x.key)])].sort();
    const hash = sha(debt.map((x) => x.key).sort().join('\n'));
    console.log(`PRE-EXISTING high/critical advisories in the ORIGINAL commit (${audit.brief(debt)}):`);
    for (const x of debt.slice(0, 40)) console.log(`  [${x.severity}] ${x.package} ${x.id} (${x.dir})${x.title ? ' - ' + x.title.slice(0, 80) : ''}`);
    if (debt.length > 40) console.log(`  ... and ${debt.length - 40} more`);
    console.log('\nApproving lets LOCAL development proceed on this code. It does NOT make anything security-clean or release-ready,\nnew high/critical advisories still block verification, and staging keeps its own strict audit.');
    const tmp = { approvals: [] }; const ok = await recordApproval(tmp, 'security-debt', hash, a); if (!ok) process.exit(1);
    writeJSON(DEBT_FILE, { keys, hash, approval: tmp.approvals[0] }); console.log(`security debt approved (${debt.length} advisories, method ${tmp.approvals[0].method}).`);
  };

  // ------------------------------------------------------------------ small probes
  const tcpOpen = (port, ms = 1500) => new Promise((res) => { const s = net.connect({ port, host: '127.0.0.1' }); const t = setTimeout(() => { s.destroy(); res(false); }, ms); s.once('connect', () => { clearTimeout(t); s.end(); res(true); }); s.once('error', () => { clearTimeout(t); res(false); }); });
  const waitTcp = async (port, seconds) => { const end = Date.now() + seconds * 1000; while (Date.now() < end) { if (await tcpOpen(port)) return true; await sleep(400); } return false; };
  const httpGet = (url, ms = 6000) => new Promise((res) => { const req = http.get(url, (r) => { let b = ''; r.on('data', (x) => { if (b.length < 4096) b += x; }); r.on('end', () => res({ status: r.statusCode, body: b })); }); req.setTimeout(ms, () => { req.destroy(); res({ error: 'timeout' }); }); req.on('error', (e) => res({ error: e.code || e.message })); });
  const listeners = (port) => { const r = cp.spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8' }); if (r.error || r.status == null) return null; return [...new Set([...r.stdout.matchAll(/pid=(\d+)/g)].map((m) => +m[1]))]; };
  const pgidOf = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return +s.slice(s.lastIndexOf(')') + 2).split(' ')[2]; } catch (e) { return null; } };
  const cwdOf = (pid) => { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch (e) { return ''; } };
  const cmdOf = (pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch (e) { return ''; } };
  const tail = (f, n = 40) => { try { return fs.readFileSync(f, 'utf8').split('\n').slice(-n).join('\n'); } catch (e) { return ''; } };
  const DB_RE = /\b(mongod|postgres|pg_ctl|initdb|mysqld|mariadbd|redis-server)\b/;

  // does this listener belong to THIS runtime? (same process group as its app, or working inside its checkout, or its data folder in the command line)
  function belongs(pid, rt) {
    const appPid = Number(tail(path.join(rt.runDir, 'app.pid'), 1).trim()) || -1;
    const cwd = cwdOf(pid);
    return pgidOf(pid) === appPid || cwd === rt.codeDir || cwd.startsWith(rt.codeDir + path.sep) || cmdOf(pid).includes(path.join(rt.runDir, 'db'));
  }

  // ------------------------------------------------------------------ deps / tools commands
  C.deps = (a) => {
    const st = activeState(); const dir = a._[0] ? path.resolve(a._[0]) : st ? dirs(st).code : PROJECT;
    const r = cp.spawnSync('node', [path.join(ROOT, 'scripts', 'aidev-deps.js'), 'install', dir, ...(a.force ? ['--force'] : []), '--run-dir', st ? dirs(st).run : path.join(ROOT, '.run')], { stdio: 'inherit', env: st ? taskEnv(st) : process.env });
    process.exitCode = r.status == null ? 1 : r.status;
  };
  C.tools = () => {
    const r = cp.spawnSync('bash', [TOOLS_SH, 'report'], { encoding: 'utf8' }); process.stdout.write(r.stdout);
    const p = cp.spawnSync('bash', [TOOLS_SH, 'path'], { encoding: 'utf8' }).stdout.trim();
    console.log(p ? `PATH is only appended to, with: ${p}` : 'nothing needs to be added to PATH');
    if (/=MISSING/.test(r.stdout)) console.log('MISSING tools are only a problem if this project starts that database. Set AIDEV_PG_BIN / AIDEV_MONGO_BIN (a folder), or EXTRA_PATH in config/projects/<project>.env.');
  };

  // ------------------------------------------------------------------ preflight
  C.preflight = async () => {
    const st = activeState() || fail('no active task');
    if (!['preflight', 'tests', 'baseline', 'implement', 'verify'].includes(st.stage)) fail(`preflight runs in the preflight stage, or as a re-check later in the task (stage is "${st.stage}")`);
    if (st.blocked) fail(`task is blocked: ${st.blocked.reason}`);
    const d = dirs(st); const cfg = effectiveConfig(); const start = cfg.START_CMD || ''; const L = LIMITS(); const W = num('AIDEV_READY_WAIT_S', 20);
    const needDb = DB_RE.test(start); const needApi = usesBackend(); const hp = cfg.HEALTH_PATH || '/';
    const guard = beginRun(st, 'preflight');
    const steps = []; const log = (name, status, detail, extra = {}) => { steps.push({ name, status, detail, ...extra }); console.log(`  ${status === 'passed' ? '✔' : status === 'failed' ? '✖' : status === 'warning' ? '!' : '-'} ${name}: ${status}${detail ? ' (' + String(detail).split('\n')[0].slice(0, 200) + ')' : ''}`); };
    const failed = () => steps.some((s) => s.status === 'failed');
    const rts = () => ({ task: { which: 'task', runDir: d.run, codeDir: d.code, p: st.ports.task }, baseline: { which: 'baseline', runDir: d.runBase, codeDir: d.base, p: st.ports.baseline } });
    const stopAll = () => { for (const w of ['task', 'baseline']) { try { runScript(st, w, ['scripts/app.sh', 'stop'], `preflight-stop-${w}.log`, {}, { timeoutS: 90 }); } catch (e) { /* best effort */ } X.stopDb(w === 'task' ? d.run : d.runBase); } };
    console.log(`preflight for task ${st.id}:`);
    try {
      // 1. runtime versions the project's tools need (Playwright needs Node 20+; this is what bit a real run)
      { const v = cp.spawnSync('node', ['-v'], { env: taskEnv(st), encoding: 'utf8' }).stdout.trim(); const major = Number((v.match(/^v(\d+)/) || [])[1]);
        if (major >= 20) log('node_version', 'passed', v); else log('node_version', 'failed', `Node ${v || 'not found'} on the task PATH; Node 20+ (22 recommended) is required`, { class: 'infrastructure', code: 'node_version' }); }
      // 2. isolation rules (no fixed ports / folders / real databases in START_CMD)
      { const iso = isolationProblems(); if (iso.length) log('isolation_rules', 'failed', iso[0], { class: 'infrastructure', code: 'not_isolated', all: iso }); else log('isolation_rules', 'passed', 'START_CMD uses only task-scoped ports and folders'); }
      // 3. six distinct, free ports (frontend, backend, database for the task AND for its baseline); busy ones are re-allocated
      { let ports = portsOf(st); const bad = []; const seen = new Set();
        ports.forEach((p, i) => { if (!p || seen.has(p)) bad.push(i); seen.add(p); });
        for (let i = 0; i < ports.length; i++) if (!bad.includes(i) && (await freePort(ports[i])) !== ports[i]) bad.push(i);
        if (bad.length) {
          const keep = new Set(ports.filter((p, i) => p && !bad.includes(i))); const fresh = await allocPorts(core.PORT_BASE + Math.floor(Math.random() * 2000), bad.length, keep);
          const names = ['app', 'backend', 'db']; bad.forEach((i, k) => { st.ports[i < 3 ? 'task' : 'baseline'][names[i % 3]] = fresh[k]; }); saveState(st, { event: 'ports-reallocated', count: bad.length });
          ports = portsOf(st);
        }
        const uniq = new Set(ports).size === 6 && ports.every(Boolean);
        log('ports', uniq ? 'passed' : 'failed', `${bad.length ? 're-allocated ' + bad.length + ' busy/missing port(s); ' : ''}task ${st.ports.task.app}/${st.ports.task.backend}/${st.ports.task.db}, baseline ${st.ports.baseline.app}/${st.ports.baseline.backend}/${st.ports.baseline.db} (frontend/backend/db)`, uniq ? {} : { class: 'infrastructure', code: 'port_in_use' }); }
      // 4. database executables
      let toolsOk = true; let toolRep = {};
      if (!needDb) log('database_tools', 'skipped', 'START_CMD starts no database');
      else {
        const rep = toolRep = Object.fromEntries(cp.spawnSync('bash', [TOOLS_SH, 'report'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((l) => l.split('=')));
        const used = ['initdb', 'pg_ctl', 'postgres', 'createdb', 'psql', 'pg_isready', 'mongod', 'mongosh', 'redis-server', 'mysqld', 'mariadbd'].filter((t) => new RegExp(`\\b${t}\\b`).test(start));
        const missing = used.filter((t) => (rep[t] ? rep[t] === 'MISSING' : cp.spawnSync('bash', ['-c', `command -v ${t}`]).status !== 0));
        toolsOk = !missing.length;
        if (toolsOk) log('database_tools', 'passed', used.map((t) => `${t}=${rep[t] || 'on PATH'}`).join(', ')); else log('database_tools', 'failed', `${missing.join(', ')} not found (searched PATH and the usual install folders). Set AIDEV_PG_BIN / AIDEV_MONGO_BIN or EXTRA_PATH.`, { class: 'infrastructure', code: 'tool_missing' });
      }
      // 5. dependencies of the task checkout (every nested package, right package manager, workspaces once)
      let depsOk = false;
      { const r = cp.spawnSync('node', [path.join(ROOT, 'scripts/aidev-deps.js'), 'install', d.code, '--run-dir', d.run], { env: { ...taskEnv(st), AIDEV_DEPS_TIMEOUT_S: String(num('AIDEV_DEPS_TIMEOUT_S', 900)) }, encoding: 'utf8', timeout: (num('AIDEV_DEPS_TIMEOUT_S', 900) + 30) * 1000, maxBuffer: 64 * 1024 * 1024 });
        const out = (r.stdout || '') + (r.stderr || ''); depsOk = r.status === 0;
        if (depsOk) log('dependencies_task', 'passed', out.split('\n').filter((x) => /^  \S/.test(x) && !/skipped/.test(x)).join('; ') || 'nothing to install');
        else { const c = classify(out + (r.error ? ' timed out after' : '')); log('dependencies_task', 'failed', out.split('\n').filter(Boolean).slice(-3).join(' | '), { class: c.class === 'unknown' ? 'infrastructure' : c.class, code: c.code === 'unrecognised' ? 'install_failed' : c.code, text: out }); } }
      // 6. early dependency audit of the ORIGINAL commit: pre-existing advisories are debt, reported apart from anything this task adds
      { const pb = readJSON(BASELINE_FILE); const tf = path.join(d.evidence, 'security-baseline.json'); fs.mkdirSync(d.evidence, { recursive: true });
        let sb = pb && pb.commit === st.baseSha && pb.complete ? pb : null; if (!sb) sb = audit.scan(d.code, { commit: st.baseSha });
        writeJSON(tf, sb); const du = audit.unapprovedDebt(sb, approvedDebt());
        if (!sb.complete) log('security_baseline', 'warning', `dependency audit incomplete (${sb.manifests.filter((m) => m.status === 'skipped').map((m) => m.dir + ': ' + m.reason).join('; ')}); verify will use the strict audit`);
        else if (du.unapproved.length) log('security_baseline', 'failed', `${audit.brief(du.unapproved)} pre-existing advisory(ies) are not approved as local debt. A human runs: node scripts/aidev.js approve security-debt`, { class: 'security', code: 'unapproved_debt' });
        else if (du.debt.length) log('security_baseline', 'passed', `${audit.brief(du.debt)} PRE-EXISTING (approved local debt): this task will be reported NOT security-clean and NOT release-ready; new advisories still block`);
        else log('security_baseline', 'passed', 'no high/critical advisories in the original commit'); }
      // 7. baseline checkout (original commit) with its own dependencies
      let baseOk = false;
      if (!failed() || (toolsOk && depsOk)) {
        let w; try { X.prepareBaseline(st); w = { status: 0, stderr: '' }; } catch (e) { w = { status: 1, stderr: String(e.message) }; }
        if (w.status !== 0) log('baseline_checkout', 'failed', w.stderr.trim(), { class: 'infrastructure', code: 'checkout' });
        else {
          const r = cp.spawnSync('node', [path.join(ROOT, 'scripts/aidev-deps.js'), 'install', d.base, '--run-dir', d.runBase], { env: taskEnv(st, 'baseline'), encoding: 'utf8', timeout: (num('AIDEV_DEPS_TIMEOUT_S', 900) + 30) * 1000, maxBuffer: 64 * 1024 * 1024 });
          baseOk = r.status === 0;
          if (baseOk) log('dependencies_baseline', 'passed', 'original commit checked out in its own folder with its own packages'); else log('dependencies_baseline', 'failed', ((r.stdout || '') + (r.stderr || '')).split('\n').filter(Boolean).slice(-3).join(' | '), { class: 'infrastructure', code: 'install_failed' });
        }
      }
      // 8. start BOTH stacks at the same time: if they could share a backend, a database or a port, it shows here
      const stackReady = toolsOk && depsOk && baseOk && !steps.some((s) => s.name === 'isolation_rules' && s.status === 'failed') && !steps.some((s) => s.name === 'ports' && s.status === 'failed');
      if (!stackReady) log('runtime', 'skipped', 'not started: a check above failed');
      else {
        const started = {};
        for (const w of ['task', 'baseline']) {
          let attempt = 0; let ok = false;
          for (;;) {
            const r = runScript(st, w, ['scripts/app.sh', 'start'], `preflight-app-${w}.log`, {}, { timeoutS: num('AIDEV_START_TIMEOUT_S', 300) });
            const appLog = tail(path.join(d.logs, w === 'task' ? 'app' : 'app-baseline', 'app.log'), 50);
            if (r.exit === 0) { ok = true; break; }
            const c = classify(r.out + '\n' + appLog);
            if (c.code === 'port_in_use' && attempt < L.retries) { attempt++; runScript(st, w, ['scripts/app.sh', 'stop'], `preflight-stop-${w}.log`, {}, { timeoutS: 90 }); X.stopDb(w === 'task' ? d.run : d.runBase);
              const keep = new Set(portsOf(st).filter((p, i) => p && (i < 3) !== (w === 'task'))); const fresh = await allocPorts(core.PORT_BASE + Math.floor(Math.random() * 2000), 3, keep); st.ports[w] = { app: fresh[0], backend: fresh[1], db: fresh[2] }; saveState(st, { event: 'ports-reallocated', runtime: w, reason: 'port_in_use' }); console.log(`    ${w}: a port was taken at start-up; re-allocated and retrying (${attempt} of ${L.retries})`); continue; }
            log(`start_${w}`, 'failed', `${r.out.split('\n').filter((x) => /✖|!|did not answer|EADDRINUSE|error/i.test(x)).slice(-2).join(' | ') || 'app.sh start failed'}`, { class: c.class === 'unknown' ? 'infrastructure' : c.class, code: c.code === 'unrecognised' ? 'start_failed' : c.code, text: r.out + '\n' + appLog }); break;
          }
          if (ok) { started[w] = true; log(`start_${w}`, 'passed', `${w} stack answered on http://127.0.0.1:${st.ports[w].app}${hp}`); }
        }
        // 9. readiness: database, API, frontend, and who owns each listener
        const R = rts();
        for (const w of Object.keys(started)) {
          const p = R[w].p; const sub = (n, s, dt, ex) => log(`${w}_${n}`, s, dt, ex);
          if (needDb) {
            const open = await waitTcp(p.db, W);
            if (!open) sub('database', 'failed', `nothing listens on the database port ${p.db}`, { class: 'infrastructure', code: 'database', text: tail(path.join(R[w].runDir, 'db', 'pg.log'), 20) });
            else {
              const pgKind = /\b(pg_ctl|postgres|initdb)\b/.test(start); const pgr = toolRep.pg_isready && toolRep.pg_isready !== 'MISSING' ? toolRep.pg_isready : null;
              if (pgKind && pgr) { // an open port is not a ready server: PostgreSQL accepts connections on its port while it is still starting or recovering (pg_isready exit 1). Poll the real readiness probe within the same readiness budget as every other wait.
                let q = cp.spawnSync(pgr, ['-q', '-h', '127.0.0.1', '-p', String(p.db)], { timeout: 10000 }); for (const end = Date.now() + W * 1000; q.status === 1 && Date.now() < end;) { await sleep(400); q = cp.spawnSync(pgr, ['-q', '-h', '127.0.0.1', '-p', String(p.db)], { timeout: 10000 }); }
                sub('database', q.status === 0 ? 'passed' : 'failed', q.status === 0 ? `PostgreSQL on port ${p.db} is ready (pg_isready)` : `port ${p.db} is open but PostgreSQL is still not ready after ${W}s (pg_isready exit ${q.status}: ${q.status === 1 ? 'rejecting connections, still starting up' : q.status === 2 ? 'no response' : 'check failed'})`, q.status === 0 ? {} : { class: 'infrastructure', code: 'database', text: tail(path.join(R[w].runDir, 'db', 'pg.log'), 20) }); }
              else sub('database', 'passed', `port ${p.db} accepts connections`);
            }
          } else sub('database', 'skipped', 'no database in START_CMD');
          if (needApi) {
            const open = await waitTcp(p.backend, W * 2);
            if (!open) sub('api', 'failed', `nothing listens on the backend port ${p.backend}`, { class: 'infrastructure', code: 'connection_refused', text: tail(path.join(d.logs, w === 'task' ? 'app' : 'app-baseline', 'app.log'), 30) });
            else { const url = `http://127.0.0.1:${p.backend}${cfg.API_HEALTH_PATH || '/'}`; const h = await httpGet(url); const good = !h.error && (cfg.API_HEALTH_PATH ? h.status >= 200 && h.status < 400 : h.status < 500);
              sub('api', good ? 'passed' : 'failed', good ? `backend answered ${h.status} on ${p.backend}` : `${url} -> ${h.error || h.status}`, good ? {} : { class: h.status >= 500 ? 'application' : 'infrastructure', code: h.status >= 500 ? 'server_error' : 'connection_refused', text: `${url} ${h.error || 'HTTP ' + h.status}` }); }
          } else sub('api', 'skipped', 'START_CMD does not use a separate ${AIDEV_BACKEND_PORT}');
          { const h = await httpGet(`http://127.0.0.1:${p.app}${hp}`); const good = !h.error && h.status >= 200 && h.status < 400 && (h.body || '').trim().length > 0;
            sub('frontend', good ? 'passed' : 'failed', good ? `${hp} answered ${h.status} with content` : `${hp} -> ${h.error || h.status}${h.status < 400 && !(h.body || '').trim() ? ' (empty body)' : ''}`, good ? {} : { class: 'infrastructure', code: 'connection_refused' }); }
          // who is actually listening on each port?
          const want = [['frontend', p.app], ...(needApi ? [['backend', p.backend]] : []), ...(needDb ? [['database', p.db]] : [])]; const other = R[w === 'task' ? 'baseline' : 'task'];
          const probs = []; let skippedOwn = false;
          for (const [what, port] of want) {
            const pids = listeners(port); if (pids === null) { skippedOwn = true; break; }
            const foreign = pids.filter((pid) => !belongs(pid, R[w])); if (!foreign.length && pids.length) continue;
            probs.push(`${what} port ${port} is ${pids.length ? (foreign.some((pid) => belongs(pid, other)) ? `served by the ${w === 'task' ? 'BASELINE' : 'TASK'} runtime (shared!)` : `held by a foreign process (${cmdOf(foreign[0]).slice(0, 60)})`) : 'not listening'}`);
          }
          if (skippedOwn) sub('ownership', 'skipped', 'ss is not available: cannot prove which process owns each port'); else sub('ownership', probs.length ? 'failed' : 'passed', probs.length ? probs.join('; ') : `every listener belongs to the ${w} runtime`, probs.length ? { class: 'infrastructure', code: 'shared_runtime', text: probs.join('\n') } : {});
        }
        if (started.task && started.baseline) {
          const db = [d.run, d.runBase].map((x) => path.join(x, 'db')); const same = db[0] === db[1] || (needDb && portsOf(st).slice(2, 3)[0] === portsOf(st).slice(5, 6)[0]);
          if (X.helpersStep) X.helpersStep(st, log);
          log('task_baseline_separate', same ? 'failed' : 'passed', same ? 'task and baseline would share a database' : 'task and baseline have different frontend, backend and database ports and data folders, and both ran at once', same ? { class: 'infrastructure', code: 'shared_runtime' } : {});
        }
      }
    } finally {
      try { stopAll(); X.keepBaseline(st); } catch (e) { /* best effort */ }
      endRun(st, guard);
    }
    // verdict, evidence, bounded retry accounting (re-read: endRun saved a fresh copy)
    const cur = activeState() || st; cur.ports = st.ports;
    const bad = steps.filter((s) => s.status === 'failed');
    const evidence = { status: bad.length ? 'failed' : 'passed', at: now(), fingerprint: preflightFingerprint(cur), ports: cur.ports, steps: steps.map(({ text, all, ...s }) => s) };
    writeJSON(path.join(d.evidence, 'preflight.json'), evidence);
    if (!bad.length) {
      X.roundOk(cur, 'preflight');
      console.log(`PREFLIGHT PASSED (${steps.filter((s) => s.status === 'passed').length} checks). ${cur.stage === 'preflight' ? 'Next: node scripts/aidev.js advance (the tester may start)' : 'Infrastructure re-checked.'}`);
      return;
    }
    process.exitCode = 1;
    // the first failure decides the class; security (needs a human) is never counted as an infrastructure retry
    const first = bad.find((s) => s.class !== 'security') || bad[0];
    const text = first.text || `${first.name}: ${first.detail}`;
    const res = X.roundFailed(cur, 'preflight', text, { precomputed: first.class && first.code ? { class: first.class, code: first.code, hint: classify(`${first.text || ''}${first.detail || ''}`).hint, signature: `${first.class}:${first.code}:${first.name}` } : undefined });
    console.log(`PREFLIGHT FAILED (${bad.map((s) => s.name).join(', ')}). The tester must NOT start.`);
    X.explain(cur, res, 'preflight');
  };
};
