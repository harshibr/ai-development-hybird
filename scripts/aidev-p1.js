// P1 reliability layer, registered by scripts/aidev.js (same pattern as aidev-infra.js).
//
//   Agent budgets      per-role active-time budget, a warning at 80%, then the task is BLOCKED (never merely warned).
//   Loop detection     repeated stops of the same typed agent with no work in between (internal Claude Code agents are ignored).
//   Retry / run caps   dispatches per role per stage, and test runs per stage.
//   Token monitoring   read from subagent transcripts after the agent stops (MONITORING; optional post-hoc budget).
//   Blocker reports    evidence/blocker.md + blocker.json for every block, with the exact way out.
//   Recovery           pause / snapshot / resume / recover keep every tracked and untracked change as a patch.
//   Baseline reuse     the original-commit checkout and its packages are reused only while provably identical.
//   aidev quick        focused tests for development iterations. It is NOT verification evidence; `aidev verify` still runs everything.
//
// What is enforced and what is not (Claude Code 2.1 hooks): a hook CANNOT kill a running subagent. When a budget is exceeded the task
// is blocked, every tool call that could change anything is denied, new agents are refused, and the hook asks the agent's turn to
// end (`continue:false`). aidev reports "blocked", never "terminated". Token use is monitored, not capped, while an agent runs.
'use strict';
const fs = require('fs');
const path = require('path');
const deps = require('./aidev-deps.js');

module.exports = function register(core) {
  const { C, X, fail, readJSON, writeJSON, dirs, taskDir, activeState, loadState, saveState, now, sha, effectiveConfig, runScript, cleanBaseline, git, treeFingerprint, controlsManifest, testsetHashNow, testsSubdir, NOISE, TERMINAL, WAITING, isAlive, nextHint, PROJECT } = core;
  const roleOf = (t) => (t ? String(t).replace(/^.*:/, '') : '');
  // Settings come from the environment first, then from the project's own config (config/project.env, config/projects/<key>.env).
  const fromConfig = (k) => { try { return effectiveConfig()[k]; } catch (e) { return undefined; } };
  // an invalid value in one source falls through to the next (environment, then project config, then the default)
  const num = (k, d) => { for (const v of [process.env[k], fromConfig(k)]) { const n = Number(v); if (v !== undefined && v !== '' && Number.isFinite(n) && n > 0) return n; } return d; };
  // Execution profiles. Light mode is for small changes and bug fixes: smaller budgets. Full mode keeps the larger ones.
  const PROFILES = {
    light: { researcher: 300, planner: 300, tester: 600, developer: 900, reviewer: 300, other: 600, runs: 3, tests: 6 },
    full: { researcher: 1200, planner: 1200, tester: 2700, developer: 3600, reviewer: 1800, other: 1800, runs: 6, tests: 30 },
  };
  const profileOf = (mode) => (mode === 'light' ? 'light' : 'full');
  // Precedence (highest first): AIDEV_<LIGHT|FULL>_AGENT_TIMEOUT_<ROLE>_S, AIDEV_AGENT_TIMEOUT_<ROLE>_S, AIDEV_AGENT_TIMEOUT_S, profile default.
  X.agentLimitS = (role, mode) => { const p = profileOf(mode); const R = String(role).toUpperCase().replace(/[^A-Z]/g, ''); const P = p.toUpperCase();
    return num(`AIDEV_${P}_AGENT_TIMEOUT_${R}_S`, num(`AIDEV_AGENT_TIMEOUT_${R}_S`, num('AIDEV_AGENT_TIMEOUT_S', PROFILES[p][role] || PROFILES[p].other))); };
  X.profiles = PROFILES;
  const LIM = (mode) => { const p = profileOf(mode); const P = p.toUpperCase();
    return { profile: p, warn: Math.min(0.99, Math.max(0.1, num('AIDEV_AGENT_WARN_PCT', 80) / 100)), runs: num(`AIDEV_${P}_AGENT_RUNS_MAX`, num('AIDEV_AGENT_RUNS_MAX', PROFILES[p].runs)), loopN: num('AIDEV_SUBAGENT_LOOP_N', 6), loopS: num('AIDEV_SUBAGENT_LOOP_S', 180),
      tests: num(`AIDEV_${P}_TEST_RUNS_MAX`, num('AIDEV_TEST_RUNS_MAX', PROFILES[p].tests)), tokens: Number(process.env.AIDEV_AGENT_TOKEN_LIMIT) > 0 ? Number(process.env.AIDEV_AGENT_TOKEN_LIMIT) : 0 }; };

  // ------------------------------------------------------------------ the agent clock (clock.json, owned by the hook)
  // What is MEASURED and what is ESTIMATED (hooks only run when something happens, so the clock is honest about it):
  //   measured  = a run bounded by two real events: SubagentStart ... SubagentStop (or a confirmed human-wait / pause / block time).
  //               A long tool call inside such a run is counted in full: no hook event during it does not make it free.
  //   estimated = a run whose start was never seen (first tool call stands in for it) or whose end was never seen
  //               (a new SubagentStart for the same role closed it at its last observed event).
  // Both count against the budget. Human approval waits, pauses and blocked time are excluded, from the moment they began.
  const clockFile = (st) => path.join(taskDir(st.id), 'clock.json');
  const secOf = (r) => (r.accS || 0) + (r.measS || 0) + (r.estS || 0);
  const emptyClock = (st, prev) => ({ stage: st.stage, roles: {}, stops: {}, toolRuns: 0, extraTests: 0, warnedTests: false, progress: 0, internalStops: 0, usage: (prev && prev.usage) || {}, history: ((prev && prev.history) || []).slice(-20) });
  const loadClock = (st) => {
    const c = readJSON(clockFile(st));
    if (c && c.stage === st.stage) return c;
    const n = emptyClock(st, c);
    if (c) n.history.push({ stage: c.stage, roles: Object.fromEntries(Object.entries(c.roles).map(([k, r]) => [k, { usedS: Math.round(secOf(r) + (r.open ? (r.open.last - r.open.start) / 1000 : 0)), dispatches: r.dispatches }])) });
    return n;
  };
  const saveClock = (st, c) => writeJSON(clockFile(st), c);
  const closeRun = (r, endMs, kind) => { // kind: 'stop' | 'confirmed' (a human wait, pause or block began) | 'orphan' (end never seen)
    if (!r || !r.open) return;
    const sec = Math.max(0, (Math.min(endMs, Date.now()) - r.open.start) / 1000);
    if (kind === 'orphan' || r.open.startedBy !== 'SubagentStart') r.estS = (r.estS || 0) + sec; else r.measS = (r.measS || 0) + sec;
    r.open = null;
  };
  const roleState = (c, role) => c.roles[role] || (c.roles[role] = { accS: 0, measS: 0, estS: 0, open: null, dispatches: 0, extraRuns: 0, warned: false, extendS: 0 });
  const usedS = (r, t) => secOf(r) + (r.open ? Math.max(0, ((t == null ? r.open.last : t) - r.open.start) / 1000) : 0);
  const splitS = (r, t) => { const open = r.open ? Math.max(0, ((t == null ? r.open.last : t) - r.open.start) / 1000) : 0; const openEst = r.open && r.open.startedBy !== 'SubagentStart'; return { meas: (r.measS || 0) + (openEst ? 0 : open), est: (r.estS || 0) + (r.accS || 0) + (openEst ? open : 0) }; };
  const stageEnteredMs = (st) => { const l = (st.log || []).slice().reverse().find((e) => e.to === st.stage); const t = l ? Date.parse(l.at) : NaN; return Number.isFinite(t) ? t : NaN; };
  X.clockOf = (st) => loadClock(st);

  X.agentTouch = (st, role, tms = Date.now()) => { // a tool call by `role` (null = the orchestrating session): returns {used, limit, warn, timeout}
    const c = loadClock(st);
    if (WAITING.has(st.stage) || st.paused || st.blocked) { // human time and blocked time are never agent time, counted from when they began
      const began = st.blocked ? Date.parse(st.blocked.at) : st.paused ? Date.parse(st.paused.at) : stageEnteredMs(st);
      for (const r of Object.values(c.roles)) if (r.open) { const ok = Number.isFinite(began) && began > r.open.start; closeRun(r, ok ? began : r.open.last, ok ? 'confirmed' : 'orphan'); }
      saveClock(st, c); return {};
    }
    c.progress++;
    if (!role) { saveClock(st, c); return {}; }
    const L = LIM(st.mode); const r = roleState(c, role);
    if (!r.open) r.open = { start: tms, last: tms, startedBy: 'first-tool-call' }; else r.open.last = tms;
    const used = usedS(r, tms); const limit = X.agentLimitS(role, st.mode) + (r.extendS || 0); const out = { used, limit };
    if (used >= limit) out.timeout = true; else if (!r.warned && used >= limit * L.warn) { r.warned = true; out.warn = true; }
    saveClock(st, c); return out;
  };
  X.agentStarted = (st, input) => { const role = roleOf(input.agent_type); if (!role) return {}; const c = loadClock(st); const r = roleState(c, role); const t = Date.now();
    if (r.open) closeRun(r, r.open.last, 'orphan'); // the previous run of this role never reported a stop: its end is only estimated
    r.open = { start: t, last: t, startedBy: 'SubagentStart' }; r.dispatches++; saveClock(st, c); return { dispatches: r.dispatches, max: LIM(st.mode).runs + (r.extraRuns || 0) }; };
  X.agentDispatchAllowed = (st, role) => { const c = loadClock(st); const r = c.roles[role]; return !(r && r.dispatches >= LIM(st.mode).runs + (r.extraRuns || 0)); };
  X.agentStopped = (st, input) => { // SubagentStop: {internal} for Claude Code's own agents, {loop} when a typed agent keeps stopping with no work between
    const c = loadClock(st); const role = roleOf(input.agent_type); const L = LIM(st.mode);
    if (!role) { c.internalStops++; saveClock(st, c); return { internal: true }; } // prompt suggestions, side questions, ...: not ours, never a blocker
    closeRun(c.roles[role], Date.now(), 'stop');
    const s = c.stops[role] || (c.stops[role] = { n: 0, streak: 0, lastProgress: -1, lastAt: 0 }); const t = Date.now();
    s.n++; s.streak = s.lastProgress === c.progress && t - s.lastAt <= L.loopS * 1000 ? s.streak + 1 : 1; s.lastProgress = c.progress; s.lastAt = t;
    const out = { role, streak: s.streak };
    if (input.agent_transcript_path) { const u = usageOf(input.agent_transcript_path); if (u) { c.usage[input.agent_id || role + ':' + s.n] = { role, ...u, at: now() }; out.usage = u; } }
    if (s.streak >= L.loopN) out.loop = { role, streak: s.streak, windowS: L.loopS };
    if (L.tokens && out.usage && out.usage.in + out.usage.out + out.usage.cacheCreate > L.tokens) out.tokenBudget = { role, used: out.usage.in + out.usage.out + out.usage.cacheCreate, limit: L.tokens };
    saveClock(st, c); return out;
  };
  const usageOf = (file) => { // tokens a subagent used, from its transcript. Duplicated message ids are collapsed. Reported as monitoring only.
    try {
      const by = new Map();
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let o; try { o = JSON.parse(line); } catch (e) { continue; }
        const m = o.message || o; const u = m && m.usage; if (!u || typeof u !== 'object') continue;
        const id = m.id || o.uuid || 'n' + by.size; const v = { in: u.input_tokens || 0, out: u.output_tokens || 0, cacheCreate: u.cache_creation_input_tokens || 0, cacheRead: u.cache_read_input_tokens || 0 };
        const cur = by.get(id); if (!cur || v.out >= cur.out) by.set(id, v);
      }
      if (!by.size) return null;
      return [...by.values()].reduce((a, v) => ({ in: a.in + v.in, out: a.out + v.out, cacheCreate: a.cacheCreate + v.cacheCreate, cacheRead: a.cacheRead + v.cacheRead, messages: a.messages + 1 }), { in: 0, out: 0, cacheCreate: 0, cacheRead: 0, messages: 0 });
    } catch (e) { return null; }
  };
  X.usageOf = usageOf;
  X.countTestRun = (st) => { const c = loadClock(st); c.toolRuns++; const max = LIM(st.mode).tests + (c.extraTests || 0); const out = { n: c.toolRuns, max };
    if (c.toolRuns > max) out.exceeded = true; else if (!c.warnedTests && c.toolRuns >= Math.ceil(max * 0.8)) { c.warnedTests = true; out.warn = true; }
    saveClock(st, c); return out; };

  // ------------------------------------------------------------------ blockers: what happened, what was tried, how to get out
  const RECOVERY = {
    agent_timeout: (b) => [`Nothing was discarded. Your changes are in the worktree and in the recovery snapshot (${b.recovery || 'recovery/'}).`, 'aidev did not terminate the agent; if a session is still open in Claude Code, press Esc there. Its tool calls are being refused.', 'Look at what changed: node scripts/aidev.js status   and   git -C <task>/code status', 'In your terminal: node scripts/aidev.js resume   then   node scripts/aidev.js unblock   (grants one fresh budget for that role)', 'Then continue with /aidev:develop. If the work is bigger than the budget, raise AIDEV_AGENT_TIMEOUT_<ROLE>_S first.'],
    agent_retry_limit: () => ['The same kind of agent was started too many times in one stage without finishing the stage.', 'Read evidence/blocker.json and the last logs, fix the cause (not by starting another agent), then: node scripts/aidev.js resume   then   node scripts/aidev.js unblock'],
    subagent_loop: () => ['A subagent stopped over and over with no work between the stops. Check the session for a hook or retry loop (node scripts/aidev.js usage shows the counters).', 'In your terminal: node scripts/aidev.js resume   then   node scripts/aidev.js unblock'],
    test_run_limit: () => ['Tests were run too many times in one stage. Read the last failures (logs/ and evidence/quick-summary.json), change the code or the plan instead of re-running.', 'Then: node scripts/aidev.js resume   then   node scripts/aidev.js unblock'],
    token_budget: () => ['An agent used more tokens than AIDEV_AGENT_TOKEN_LIMIT. This is measured after the agent stopped, so it is a stop for the NEXT step, not a cap on the agent that already ran.', 'Review its output, then: node scripts/aidev.js resume   then   node scripts/aidev.js unblock'],
  };
  const GENERIC = () => ['Read the failure above and the log it names.', 'Fix the cause, then: node scripts/aidev.js resume', 'A human clears an automatic stop in a terminal: node scripts/aidev.js unblock'];
  X.writeBlocker = (st, info = {}) => {
    const d = dirs(st); const b = st.blocked || {}; const code = info.code || b.code || (b.auto ? 'repeated_failure' : 'manual');
    const files = (dir) => { try { return fs.readdirSync(dir).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((x, y) => y.t - x.t).slice(0, 8).map((x) => path.relative(d.task, path.join(dir, x.f))); } catch (e) { return []; } };
    const rd = path.join(d.task, 'recovery'); const rec = (() => { try { return fs.readdirSync(rd).filter((f) => f.endsWith('.json')).sort().pop(); } catch (e) { return null; } })();
    const rep = { at: now(), taskId: st.id, stage: b.from || st.stage, class: info.class || b.class || (b.auto ? 'infrastructure' : 'manual'), code, role: info.role || b.role || null, reason: b.reason || info.reason || 'unspecified',
      attempted: info.attempted || (st.log || []).slice(-8).map((e) => `${e.at.slice(11, 19)} ${e.event}${e.step ? ' ' + e.step : ''}${e.code ? ' ' + e.code : ''}${e.verdict ? ' ' + e.verdict : ''}`),
      evidence: [...files(d.evidence), ...files(d.logs).slice(0, 4)], recoverySnapshot: rec ? path.join('recovery', rec) : null };
    rep.recovery = (RECOVERY[code] || GENERIC)({ recovery: rep.recoverySnapshot });
    fs.mkdirSync(d.evidence, { recursive: true });
    writeJSON(path.join(d.evidence, 'blocker.json'), rep);
    const md = [`# Task blocked: ${code}`, '', `- Task: ${st.id}`, `- Stage: ${rep.stage}`, `- Class: ${rep.class}`, rep.role ? `- Agent role: ${rep.role}` : null, `- When: ${rep.at}`, '', '## Why', rep.reason, '', '## What was tried (latest events)', ...rep.attempted.map((x) => '- ' + x), '', '## Evidence', ...(rep.evidence.length ? rep.evidence.map((x) => '- ' + x) : ['- (none yet)']), rep.recoverySnapshot ? `- your changes are preserved in ${rep.recoverySnapshot} (patch next to it)` : '', '', '## Recommended recovery', ...rep.recovery.map((x, i) => `${i + 1}. ${x}`), ''].filter((x) => x != null).join('\n');
    fs.writeFileSync(path.join(d.evidence, 'blocker.md'), md);
    const arch = path.join(d.evidence, 'blockers'); fs.mkdirSync(arch, { recursive: true }); writeJSON(path.join(arch, `${String(fs.readdirSync(arch).length + 1).padStart(2, '0')}-${code}.json`), rep);
    return rep;
  };
  X.onBlock = (st, info = {}) => { try { st.blocked.code = st.blocked.code || info.code; X.saveRecovery(st, info.code || 'blocked'); X.writeBlocker(st, info); } catch (e) { /* a report must never break the block itself */ } };
  X.autoBlock = (st, info) => { // info: {code, class, role, reason}
    if (st.blocked) return st.blocked;
    st.blocked = { auto: true, agentLimit: true, code: info.code, class: info.class || 'infrastructure', role: info.role || null, at: now(), from: st.stage, reason: `STOPPED AUTOMATICALLY: ${info.reason}. Nothing was discarded. A human runs, in a terminal: node scripts/aidev.js resume, then node scripts/aidev.js unblock` };
    saveState(st, { event: 'auto-blocked', code: info.code, role: info.role, stage: st.stage });
    try { const c = loadClock(st); Object.values(c.roles).forEach((r) => closeRun(r, Date.parse(st.blocked.at), 'confirmed')); saveClock(st, c); } catch (e) { /* accounting only */ }
    X.onBlock(st, info); return st.blocked;
  };

  // ------------------------------------------------------------------ the PreToolUse decision for budgets and a blocked task
  const RO_BASH = /^(cat|ls|head|tail|grep|rg|wc|pwd|stat|diff|git\s+(status|diff|log|show|ls-files|rev-parse)|sed\s+-n)\b/;
  const RO_AIDEV = /scripts\/aidev\.js\s+(status|gate|resume|blocker|usage|report|controls|env)\b/;
  const readOnlyBash = (cmd) => !/(^|[^>0-9&])>>?(?!&)|\btee\b|\$\(|`/.test(cmd) && String(cmd).replace(/\\\n/g, ' ').split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean).every((s) => RO_BASH.test(s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '')) || RO_AIDEV.test(s));
  // returns { deny, stop, warn } or null. Never throws into the hook.
  X.agentPre = (st, input) => {
    const tool = input.tool_name; const role = roleOf(input.agent_type); const sub = !!role;
    const writes = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool); const launches = tool === 'Agent' || tool === 'Task';
    if (TERMINAL.has(st.stage)) return null;
    if (st.blocked) {
      try { X.agentTouch(st, null); } catch (e) { /* accounting only */ } // closes any open run at the moment the block began
      const b = st.blocked; const why = `task ${st.id} is BLOCKED${b.code ? ' (' + b.code + ')' : ''}: ${String(b.reason).slice(0, 220)}. Nothing that changes files, runs tests or starts agents is allowed until a human runs "node scripts/aidev.js unblock" in a terminal. Report: .aidev/tasks/${st.id}/evidence/blocker.md. aidev blocks the task and refuses tools; it does not terminate a running agent.`;
      if (writes || launches || (tool === 'Bash' && !readOnlyBash((input.tool_input || {}).command || ''))) return { deny: why, stop: sub };
      return null;
    }
    if (TERMINAL.has(st.stage)) return null;
    if (launches) { const r = roleOf((input.tool_input || {}).subagent_type); if (r && !X.agentDispatchAllowed(st, r)) { const blk = X.autoBlock(st, { code: 'agent_retry_limit', role: r, reason: `the "${r}" agent was started ${LIM(st.mode).runs} times in stage "${st.stage}" (AIDEV_AGENT_RUNS_MAX)` }); return { deny: blk.reason, stop: false }; } }
    if (tool === 'Bash' && /run-tests\.sh|aidev\.js\s+quick\b/.test((input.tool_input || {}).command || '')) {
      const t = X.countTestRun(st);
      if (t.exceeded) { const blk = X.autoBlock(st, { code: 'test_run_limit', class: 'test', role: role || null, reason: `tests were started ${t.n} times in stage "${st.stage}" (limit ${t.max}, AIDEV_TEST_RUNS_MAX)` }); return { deny: blk.reason, stop: sub }; }
      if (t.warn) var warnTests = `aidev: ${t.n} of ${t.max} test runs used in stage "${st.stage}". After the limit the task is blocked: change the code or plan instead of re-running.`;
    }
    const tr = X.agentTouch(st, sub ? role : null);
    if (tr.timeout) { const blk = X.autoBlock(st, { code: 'agent_timeout', role, reason: `the ${role} agent used ${Math.round(tr.used / 60)} min of its ${Math.round(tr.limit / 60)} min ${LIM(st.mode).profile}-mode budget in stage "${st.stage}" (human approval waits, pauses and blocked time are not counted)${tr.used - tr.limit > 60 ? `. It was noticed ${Math.round((tr.used - tr.limit) / 60)} min after the limit because hooks only run when an agent calls a tool` : ''}` }); return { deny: blk.reason, stop: true }; }
    if (tr.warn) return { warn: `aidev: the ${role} agent has used ${Math.round(tr.used / 60)} of ${Math.round(tr.limit / 60)} minutes. At the limit the task is blocked and tool calls are refused. Finish this step, save your work and report; do not start new large steps.` };
    if (typeof warnTests === 'string') return { warn: warnTests };
    return null;
  };
  X.agentStopHandle = (st, input) => {
    const r = X.agentStopped(st, input);
    if (r.loop) X.autoBlock(st, { code: 'subagent_loop', role: r.role, reason: `the ${r.role} agent stopped ${r.loop.streak} times in a row, each within ${r.loop.windowS}s of the last, with no work in between (AIDEV_SUBAGENT_LOOP_N)` });
    else if (r.tokenBudget) X.autoBlock(st, { code: 'token_budget', role: r.role, reason: `the ${r.role} agent used ${r.tokenBudget.used} tokens (limit ${r.tokenBudget.limit}, AIDEV_AGENT_TOKEN_LIMIT; measured after it stopped)` });
    return r;
  };

  // ------------------------------------------------------------------ recovery snapshots: tracked AND untracked work, as a patch
  X.saveRecovery = (st, reason) => {
    const d = dirs(st); if (!fs.existsSync(path.join(d.code, '.git'))) return null;
    const rd = path.join(d.task, 'recovery'); fs.mkdirSync(rd, { recursive: true });
    const n = fs.readdirSync(rd).filter((f) => f.endsWith('.json')).length + 1;
    const untracked = git(d.code, ['ls-files', '--others', '--exclude-standard']).split('\n').filter((f) => f && !NOISE.test(f));
    for (const f of untracked) git(d.code, ['add', '-N', '--', f], { allowFail: true, raw: true });
    const patch = git(d.code, ['diff', 'HEAD', '--binary'], { raw: true }).stdout || '';
    for (const f of untracked) git(d.code, ['reset', '-q', '--', f], { allowFail: true, raw: true });
    const slug = String(reason || 'snapshot').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 30); const base = `${String(n).padStart(2, '0')}-${slug}`;
    fs.writeFileSync(path.join(rd, base + '.patch'), patch);
    const ts = readJSON(path.join(d.task, 'testset.json'));
    const man = { at: now(), reason, stage: st.stage, baseSha: st.baseSha, branch: st.branch, patchFile: base + '.patch', patchSha256: sha(patch), bytes: patch.length, fingerprint: treeFingerprint(d.code), testsetHash: ts ? ts.hash : null, controls: st.controls || null,
      files: [...git(d.code, ['diff', 'HEAD', '--name-only']).split('\n').filter(Boolean), ...untracked].sort(), untracked };
    writeJSON(path.join(rd, base + '.json'), man);
    for (const old of fs.readdirSync(rd).filter((f) => f.endsWith('.json')).sort().slice(0, -20)) { fs.rmSync(path.join(rd, old), { force: true }); fs.rmSync(path.join(rd, old.replace(/\.json$/, '.patch')), { force: true }); }
    return { file: path.join('recovery', base + '.json'), ...man };
  };
  const latestRecovery = (st) => { const rd = path.join(dirs(st).task, 'recovery'); try { const f = fs.readdirSync(rd).filter((x) => x.endsWith('.json')).sort().pop(); return f ? { dir: rd, man: readJSON(path.join(rd, f)), name: f } : null; } catch (e) { return null; } };

  const origRecover = C.recover;
  C.recover = (a) => {
    const id = a._[0] || fail('usage: aidev recover <taskId> --into <dir> [--recovery]'); const st = loadState(id); const d = dirs(st);
    if (!a.recovery && fs.existsSync(path.join(d.task, 'recover.json'))) return origRecover(a);
    const lr = latestRecovery(st) || fail('no completed export and no recovery snapshot for this task (aidev snapshot makes one)');
    const pf = path.join(lr.dir, lr.man.patchFile); const patch = fs.readFileSync(pf, 'utf8');
    if (sha(patch) !== lr.man.patchSha256) fail('the recovery patch does not match its recorded hash');
    const into = path.resolve(a.into || path.join(d.task, 'recovered')); if (fs.existsSync(into)) fail(`${into} already exists`);
    git(PROJECT, ['worktree', 'add', '-q', '--detach', into, lr.man.baseSha]);
    if (patch.length) { const r = require('child_process').spawnSync('git', ['-C', into, 'apply', '--whitespace=nowarn', pf], { encoding: 'utf8' }); if (r.status !== 0) fail('the recovery patch does not apply to a clean baseline: ' + (r.stderr || '').trim()); }
    const fp = treeFingerprint(into);
    console.log(`recovered into ${into}\n  from snapshot ${lr.name} (${lr.man.reason}, stage ${lr.man.stage}), base ${lr.man.baseSha.slice(0, 8)}, ${lr.man.files.length} file(s)\n  fingerprint ${fp === lr.man.fingerprint ? 'IDENTICAL to the task worktree at that moment' : 'DIFFERS (' + fp + ')'}`);
    if (fp !== lr.man.fingerprint) process.exitCode = 1;
  };
  C.snapshot = (a) => { const st = activeState() || fail('no active task'); const r = X.saveRecovery(st, a._.join(' ') || 'manual') || fail('no worktree yet: nothing to snapshot'); console.log(`snapshot ${r.file}: ${r.files.length} file(s) (${r.untracked.length} untracked), ${r.bytes} bytes. Rebuild with: node scripts/aidev.js recover ${st.id} --into <dir> --recovery`); };

  // ------------------------------------------------------------------ pause / resume / block / unblock
  const stopOwned = (st) => { const d = dirs(st); for (const w of ['task', 'baseline']) { const rd = w === 'task' ? d.run : d.runBase; if (fs.existsSync(rd)) { try { runScript(st, w, ['scripts/app.sh', 'stop'], `pause-stop-${w}.log`, {}, { timeoutS: 90 }); } catch (e) { /* best effort */ } X.stopDb(rd); } } };
  C.pause = (a) => {
    const st = activeState() || fail('no active task');
    if (st.running && isAlive(st.running.pid) && st.running.pid !== process.pid) fail(`"${st.running.step}" is still running (pid ${st.running.pid}); wait for it or stop it first`);
    const d = dirs(st); const reason = a._.join(' ') || 'waiting for the human'; let snap = null;
    if (fs.existsSync(path.join(d.code, '.git'))) { snap = X.saveRecovery(st, 'pause'); }
    stopOwned(st);
    const ts = readJSON(path.join(d.task, 'testset.json'));
    st.paused = { reason, at: now(), stage: st.stage, tree: snap ? snap.fingerprint : null, tests: ts ? ts.hash : null, controls: st.controls || null, recovery: snap ? snap.file : null };
    const c = loadClock(st); Object.values(c.roles).forEach((r) => closeRun(r, Date.now(), 'confirmed')); saveClock(st, c);
    saveState(st, { event: 'paused', reason });
    console.log(`paused at "${st.stage}": ${snap ? `${snap.files.length} changed file(s) saved in ${snap.file}; ` : ''}processes owned by this task stopped; nothing was deleted. Continue with: node scripts/aidev.js resume`);
  };
  const origResume = C.resume;
  C.resume = () => {
    const st0 = activeState() || fail('no active task');
    if (st0.running && !isAlive(st0.running.pid) && fs.existsSync(path.join(dirs(st0).code, '.git'))) { const s = X.saveRecovery(st0, 'interrupted'); if (s) console.log(`interrupted step: your changes were saved first (${s.file})`); }
    origResume();
    const st = activeState(); if (!st) return; const d = dirs(st); const problems = [];
    if (st.paused) {
      if (!fs.existsSync(path.join(d.code, '.git'))) problems.push('the worktree is missing');
      const ts = readJSON(path.join(d.task, 'testset.json'));
      if (ts && fs.existsSync(path.join(d.code, '.git')) && testsetHashNow(st, ts) !== ts.hash) problems.push('test files differ from the frozen set (reopen tests, then run baseline-verify)');
      if (st.controls && controlsManifest().hash !== st.controls) problems.push('control files changed while paused (revert them, or a human runs: node scripts/aidev.js controls-accept)');
      if (problems.length) { console.log('NOT resumed (still paused):\n  - ' + problems.join('\n  - ')); process.exitCode = 1; return; }
      const p = st.paused; const now2 = fs.existsSync(path.join(d.code, '.git')) ? treeFingerprint(d.code) : null;
      if (p.tree && now2 && p.tree !== now2) console.log('note: files changed while the task was paused; they were kept. Earlier evidence for them is stale and the gates will say so.');
      st.paused = null; saveState(st, { event: 'resumed' }); console.log('resumed: worktree, tests and control files verified.');
    }
    if (st.blocked) { console.log(`\nStill BLOCKED${st.blocked.code ? ' (' + st.blocked.code + ')' : ''}: ${st.blocked.reason}\nReport: .aidev/tasks/${st.id}/evidence/blocker.md\nA human clears it in a terminal: node scripts/aidev.js unblock`); }
  };
  const origBlock = C.block;
  C.block = (a) => { origBlock(a); const st = activeState(); if (st && st.blocked) X.onBlock(st, { code: 'manual', class: 'manual' }); };
  const origUnblock = C.unblock;
  C.unblock = () => {
    const pre = activeState(); const b = pre && pre.blocked ? { ...pre.blocked } : null;
    origUnblock();
    const st = activeState(); if (!st || st.blocked || !b) return;
    const c = loadClock(st);
    if (b.agentLimit || ['agent_timeout', 'agent_retry_limit', 'subagent_loop', 'test_run_limit', 'token_budget'].includes(b.code)) {
      for (const [role, r] of Object.entries(c.roles)) { if (r.open) closeRun(r, Date.parse(b.at) || Date.now(), 'confirmed'); if (!b.role || b.role === role) { r.accS = 0; r.measS = 0; r.estS = 0; r.dispatches = 0; r.warned = false; r.extendS = 0; r.extraRuns = 0; } }
      c.toolRuns = 0; c.extraTests = 0; c.warnedTests = false; c.stops = {}; saveClock(st, c);
      saveState(st, { event: 'budget-reset', code: b.code, role: b.role || null }); console.log(`budget reset for ${b.role || 'all agents'} (${b.code}); the human who typed this accepted a fresh budget`);
    }
  };
  const origStatus = C.status;
  C.status = (a) => { origStatus(a); const st = activeState(); if (!st) return; const c = readJSON(clockFile(st));
    if (c && c.stage === st.stage && Object.keys(c.roles).length) console.log(`agent time this stage (${LIM(st.mode).profile} profile): ` + Object.entries(c.roles).map(([r, v]) => `${r} ${Math.round(usedS(v) / 60)}/${Math.round((X.agentLimitS(r, st.mode) + (v.extendS || 0)) / 60)} min`).join(', '));
    if (st.blocked) console.log(`blocker report: .aidev/tasks/${st.id}/evidence/blocker.md   (node scripts/aidev.js blocker)`); };
  C.blocker = () => { const st = activeState() || fail('no active task'); const f = path.join(dirs(st).evidence, 'blocker.md'); if (!fs.existsSync(f)) { console.log(st.blocked ? `blocked: ${st.blocked.reason} (no report written yet)` : 'no blocker'); return; } process.stdout.write(fs.readFileSync(f, 'utf8')); };
  C.usage = () => {
    const st = activeState() || fail('no active task'); const c = loadClock(st); const L = LIM(st.mode);
    console.log(`stage ${st.stage}, ${L.profile} profile  (an exhausted budget blocks the task; warning at ${Math.round(L.warn * 100)}%; human approval waits, pauses and blocked time are not counted)`);
    for (const [role, r] of Object.entries(c.roles)) { const x = splitS(r); console.log(`  ${role.padEnd(10)} ${Math.round(usedS(r) / 60)} of ${Math.round((X.agentLimitS(role, st.mode) + (r.extendS || 0)) / 60)} min  (measured ${Math.round(x.meas / 60)}, estimated ${Math.round(x.est / 60)}), started ${r.dispatches} of ${L.runs + (r.extraRuns || 0)} allowed time(s)`); }
    console.log(`  test runs this stage: ${c.toolRuns} of ${L.tests + (c.extraTests || 0)};  stops by typed agents: ${Object.entries(c.stops).map(([r, s]) => `${r}=${s.n}`).join(' ') || 'none'};  internal Claude Code stops ignored: ${c.internalStops}`);
    console.log('  measured = start and end both seen by hooks; estimated = one of them was not. Both count against the budget. aidev learns of an overrun only when a hook runs.');
    const u = Object.values(c.usage); if (u.length) { const s = u.reduce((a, x) => ({ in: a.in + x.in, out: a.out + x.out, cc: a.cc + x.cacheCreate, cr: a.cr + x.cacheRead }), { in: 0, out: 0, cc: 0, cr: 0 }); console.log(`  tokens (monitored after each agent stops, from its transcript; an estimate, not billing): input ${s.in}, output ${s.out}, cache-write ${s.cc}, cache-read ${s.cr}${L.tokens ? `; post-hoc limit per agent ${L.tokens}` : ''}`); }
    else console.log('  tokens: no subagent transcript has been read yet');
  };

  // ------------------------------------------------------------------ baseline reuse
  const BENV = 'baseline-env.json';
  const depsState = (dir) => { try { const pl = deps.plan(dir); return { fp: deps.fingerprint(dir, pl), present: deps.present(dir, pl) }; } catch (e) { return { fp: null, present: false }; } };
  const cfgHash = () => { const c = effectiveConfig(); return sha(JSON.stringify(['INSTALL_CMD', 'INSTALL_MODE', 'INSTALL_ALWAYS', 'BUILD_CMD', 'START_CMD', 'TESTS_SUBDIR', 'HEALTH_PATH', 'API_HEALTH_PATH'].map((k) => c[k] || '')) + process.version); };
  const dirtyBase = (d) => git(d.base, ['status', '--porcelain', '--', '.', ':!' + testsSubdir()], { allowFail: true }).split('\n').filter((l) => l && !NOISE.test(l));
  X.prepareBaseline = (st) => {
    const d = dirs(st); const t0 = Date.now(); const rec = readJSON(path.join(d.task, BENV)); const why = [];
    if (process.env.AIDEV_BASELINE_REUSE === '0') why.push('reuse disabled (AIDEV_BASELINE_REUSE=0)');
    else if (!rec) why.push('no cached baseline environment');
    else if (!fs.existsSync(path.join(d.base, '.git'))) why.push('baseline checkout is missing');
    else {
      const head = git(d.base, ['rev-parse', 'HEAD'], { allowFail: true }).trim();
      if (head !== st.baseSha || rec.baseSha !== st.baseSha) why.push('the baseline commit changed');
      if (rec.config !== cfgHash()) why.push('runtime configuration changed (install/start commands, tests folder, Node)');
      const cur = depsState(d.base);
      if (cur.fp !== rec.depsFp) why.push('dependency manifests or lockfiles changed');
      if (!cur.present) why.push('installed packages are missing');
      const dirty = dirtyBase(d); if (dirty.length) why.push(`the baseline checkout was modified (${dirty.length} path(s), e.g. ${dirty[0].trim()})`);
    }
    if (!why.length) { // immutable baseline: only the tests folder and the runtime state are reset
      const ts = testsSubdir();
      git(d.base, ['checkout', '-q', '--', ts], { allowFail: true, raw: true }); git(d.base, ['clean', '-fdq', '--', ts], { allowFail: true, raw: true });
      try { runScript(st, 'baseline', ['scripts/app.sh', 'stop'], 'baseline-reuse-stop.log', {}, { timeoutS: 90 }); } catch (e) { /* nothing running */ }
      X.stopDb(d.runBase);
      try { for (const f of fs.readdirSync(d.runBase)) if (!['deps.hash', 'install.hash'].includes(f)) fs.rmSync(path.join(d.runBase, f), { recursive: true, force: true }); } catch (e) { /* no run dir yet */ }
      const out = { reused: true, reasons: [], ms: Date.now() - t0 }; saveState(st, { event: 'baseline-env', reused: true }); return out;
    }
    cleanBaseline(st); fs.mkdirSync(path.dirname(d.base), { recursive: true }); fs.rmSync(path.join(d.task, BENV), { force: true });
    git(PROJECT, ['worktree', 'add', '-q', '--detach', d.base, st.baseSha]);
    const out = { reused: false, reasons: why, ms: Date.now() - t0 }; saveState(st, { event: 'baseline-env', reused: false, why: why[0] }); return out;
  };
  X.keepBaseline = (st) => { // after a run: remember the checkout only if it is still the original commit with its packages
    const d = dirs(st); const f = path.join(d.task, BENV);
    try {
      if (!fs.existsSync(path.join(d.base, '.git')) || dirtyBase(d).length) { fs.rmSync(f, { force: true }); return false; }
      const ds = depsState(d.base); if (!ds.present) { fs.rmSync(f, { force: true }); return false; }
      writeJSON(f, { baseSha: st.baseSha, config: cfgHash(), depsFp: ds.fp, at: now() }); return true;
    } catch (e) { return false; }
  };
  C['baseline-env'] = () => { const st = activeState() || fail('no active task'); const rec = readJSON(path.join(dirs(st).task, BENV)); console.log(rec ? `baseline environment cached: commit ${rec.baseSha.slice(0, 8)}, packages ${String(rec.depsFp).slice(0, 8)}, since ${rec.at}` : 'no cached baseline environment (the next baseline-verify creates one)'); };

  // ------------------------------------------------------------------ aidev quick: focused tests while developing (NOT verification evidence)
  C.quick = (a) => {
    const st = activeState() || fail('no active task'); const d = dirs(st);
    if (!['tests', 'implement', 'verify'].includes(st.stage)) fail(`quick runs in the tests, implement or verify stage (stage is ${st.stage})`);
    if (st.blocked) fail(`task is blocked: ${st.blocked.reason}`);
    const ts = readJSON(path.join(d.task, 'testset.json')) || fail('freeze the tests first (aidev freeze-tests): quick runs the frozen spec files');
    if (testsetHashNow(st, ts) !== ts.hash) fail('test files differ from the frozen set');
    let specs = ts.specFiles; if (a._.length) specs = specs.filter((s) => a._.some((p) => s.includes(p))); if (!specs.length) fail('no frozen spec file matches');
    fs.mkdirSync(d.evidence, { recursive: true }); const out = path.join(d.evidence, 'quick-run.json'); const t0 = Date.now();
    const r = runScript(st, 'task', ['scripts/run-tests.sh', 'focus', 'aidev', '--files', specs.join(','), '--json', out], 'quick-run.log');
    const j = readJSON(out); const s = j && j.summary && j.summary.tests;
    writeJSON(path.join(d.evidence, 'quick-summary.json'), { at: now(), notVerificationEvidence: true, specs, exit: r.exit, ms: Date.now() - t0, passed: s ? s.passed : null, failed: s ? s.failed : null });
    console.log(`quick (focused, ${specs.length} frozen spec file(s), ${Math.round((Date.now() - t0) / 1000)}s): ${s ? `${s.passed} passed, ${s.failed} failed` : 'no result file'}. This is NOT verification: "aidev verify" still runs every mandatory check.`);
    if (r.exit !== 0) { process.exitCode = 1; const c = core.classify(r.out.split('\n').slice(-60).join('\n')); if (c.class === 'infrastructure') { const res = X.roundFailed(st, 'quick', r.out.split('\n').slice(-60).join('\n')); X.explain(st, res, 'quick'); } else console.log(`  failure class: ${c.class} (${c.code}). ${c.hint}`); }
    else X.roundOk(st, 'quick');
  };

  // ------------------------------------------------------------------ a human may extend a budget (never a gate)
  C.extend = (a) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) fail('budgets are extended by a human, in a terminal: node scripts/aidev.js extend time <role> <minutes> | runs <role> <n> | tests <n>');
    const st = activeState() || fail('no active task'); const kind = a._[0]; const c = loadClock(st);
    if (kind === 'time') { const role = a._[1]; const m = Number(a._[2]); if (!role || !(m > 0 && m <= 120)) fail('usage: extend time <role> <minutes 1-120>'); roleState(c, role).extendS += m * 60; }
    else if (kind === 'runs') { const role = a._[1]; const n = Number(a._[2]); if (!role || !(n >= 1 && n <= 5)) fail('usage: extend runs <role> <1-5>'); roleState(c, role).extraRuns += n; }
    else if (kind === 'tests') { const n = Number(a._[1]); if (!(n >= 1 && n <= 20)) fail('usage: extend tests <1-20>'); c.extraTests = (c.extraTests || 0) + n; }
    else fail('usage: extend time <role> <minutes> | runs <role> <n> | tests <n>');
    saveClock(st, c); saveState(st, { event: 'budget-extended', kind, args: a._.slice(1), method: 'tty' });
    console.log(`extended (${kind} ${a._.slice(1).join(' ')}) for stage "${st.stage}" only. This changes a budget, never a verification gate. If the task is blocked, run: node scripts/aidev.js unblock`);
  };
};
