#!/usr/bin/env node
// Claude Code hook entry point (PreToolUse / Stop / SubagentStart / SubagentStop / SessionStart). Node, no dependencies.
//
// What this is, honestly:
//   - PreToolUse role + protected-path rules are PREVENTIVE for Claude Code's own tool calls (Edit/Write/Bash). Bash matching is
//     pattern based, so it is BEST-EFFORT: a determined agent can write a script that does what a command pattern forbids.
//     The real backstop is the DETECTIVE gate in scripts/aidev.js (control hashes, frozen-test hashes, tree fingerprints).
//   - Stop is stage-aware and cannot loop: it never blocks at approval/blocked/paused stages, honours stop_hook_active, and blocks
//     at most twice per stage. SubagentStop never blocks (researcher/planner/reviewer finish their own job; nothing to gate).
'use strict';
const fs = require('fs');
const path = require('path');
const core = require('./aidev.js');

const ROOT = core.ROOT;
const roleOf = (t) => (t ? String(t).replace(/^.*:/, '') : '');
const RO_ROLES = new Set(['researcher', 'planner', 'reviewer']);
const AIDEV_RE = /\bscripts\/aidev\.js\s+([a-z-]+)/;
const PROT_TOKEN = /(^|[\s'"=:;(])\.?\/?(scripts|deploy|templates|plugin|\.claude|config|docs|test|\.aidev|\.vscode|workspace)(\/|[\s'")]|$)|CLAUDE\.md|playwright\.config|helpers\/(fixtures|app|accounts|db|data|api|selftest)\b|(^|[\s'"/])\.github(\/|[\s'"]|$)/;
const WRITE_OP = /(?:^|[^>0-9&])>>?(?!&)|\btee\b|\bsed\s+(-[a-zA-Z]*i|--in-place)|\bcp\b|\bmv\b|\brm\b|\bln\b|\bchmod\b|\bchown\b|\btruncate\b|\bdd\b|\binstall\b|\bpatch\b|\bgit\s+apply\b|\bunlink\b/;
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'blame', 'grep', 'ls-tree', 'cat-file', 'describe', 'shortlog']);
const SCRIPT_OK = new Set(['app', 'run-tests', 'security-check', 'test-integrity', 'explore', 'doctor', 'clean-test-data']);
const FORBIDDEN_CMD = new Set(['gh', 'sudo', 'su', 'docker', 'docker-compose', 'kubectl', 'ssh', 'scp', 'rsync', 'coolify', 'systemctl', 'chmod', 'chown', 'crontab']);

function readState() { try { return core.activeState(); } catch (e) { return null; } }

function bashSegments(cmd) {
  return String(cmd).replace(/\\\n/g, ' ').split(/&&|\|\||;|\||\n/).map((s) => s.trim()).filter(Boolean);
}
function stripPrefix(seg) { // leading VAR=x and harmless wrappers
  let s = seg;
  for (let i = 0; i < 6; i++) { const n = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, '').replace(/^(timeout\s+\S+|time|nohup|nice|stdbuf\s+\S+|command|env)\s+/, ''); if (n === s) break; s = n; }
  return s;
}

function decideBash(input, st) {
  const role = roleOf(input.agent_type); const sub = !!input.agent_type;
  const cmd = input.tool_input && input.tool_input.command || '';
  const deny = (reason) => ({ decision: 'deny', reason });
  if (/(curl|wget)[^|;&]*\|\s*(ba)?sh\b/.test(cmd)) return deny('piping downloads into a shell is not allowed');
  for (const raw of bashSegments(cmd)) {
    const seg = stripPrefix(raw); const words = seg.split(/\s+/); const w0 = words[0].replace(/^.*\//, '');
    if (FORBIDDEN_CMD.has(w0)) return deny(`"${w0}" is not available to agents (no infrastructure, hosting or privilege changes)`);
    if (w0 === 'git') {
      let i = 1; while (i < words.length && words[i].startsWith('-')) i += words[i] === '-C' || words[i] === '-c' ? 2 : 1;
      const g = words[i];
      if (!GIT_READ.has(g)) return deny(`git ${g || ''} is not allowed: agents never commit, push, reset, switch branches or touch worktrees. The human does that.`);
    }
    if (/^(node|nodejs|python3?|perl|ruby|php)$/.test(w0) && /\s(-e|-p|--eval|--print|-c)\b/.test(' ' + words.slice(1).join(' '))) return deny(`inline code (${w0} ${words[1]}) is not allowed: it bypasses path protection. Put code in a file inside the worktree.`);
    if (/^(bash|sh|zsh)$/.test(w0) && /\s-c\b/.test(' ' + words.slice(1).join(' ')) || w0 === 'eval') return deny('bash -c / eval is not allowed (it bypasses command checks)');
    const sc = seg.match(/^(?:bash\s+|sh\s+)?\.?\/?(?:[^\s]*\/)?scripts\/([a-z-]+)\.(sh|js|mjs)\b/);
    const loadOk = sc && sc[1] === 'load-project' && !sub && !(st && !core.TERMINAL.has(st.stage)); // /aidev:onboard (main thread, no task running) may load a project
    if (sc && !loadOk && !SCRIPT_OK.has(sc[1]) && sc[1] !== 'aidev') return deny(`scripts/${sc[1]}.${sc[2]} is not available to agents (release, deployment, hosting, project loading and pipeline scripts are human-run)`);
    if (/(^|\s)(\.\/)?deploy\//.test(seg)) return deny('deploy/ is out of scope for agents');
    const am = seg.match(AIDEV_RE);
    if (am) {
      const c = am[1];
      if (['approve', 'reject', 'controls-accept', 'waive', 'extend', 'unblock'].includes(c)) return deny('approvals, budget extensions and unblocking are the human\'s; agents never run aidev approve/reject/controls-accept/waive/extend/unblock');
      if (['release', 'release-report'].includes(c)) return deny('releasing and release reports use the human\'s git/GitHub login: they are run by the human in a terminal, never by an agent');
      if (sub && !['status', 'next', 'exec', 'env', 'quick', 'usage', 'blocker'].includes(c)) return deny(`subagents may only run aidev status/next/exec/env/quick/usage/blocker (the orchestrating skill runs "${c}")`);
    }
    // writes aimed at protected locations
    const probe = seg.replace(/\d?>&\d|\d?>\s*\/dev\/null|&>\s*\/dev\/null/g, '');
    if (WRITE_OP.test(probe)) {
      if (PROT_TOKEN.test(probe) && !/\.aidev\/tasks\/[^/\s]+\/code\//.test(probe.replace(/\.aidev\/tasks\/[^/\s]+\/code\/\S*/g, 'OK'))) {
        if (!/^\s*rm\b[^;]*\b(node_modules|test-results|playwright-report)\b/.test(probe)) return deny('shell writes to protected paths (scripts, config, templates, docs, plugin, .claude, .aidev state, workspace, test controls) are not allowed');
      }
      if (role === 'developer' && /(^|[\s'"/])tests\//.test(probe)) return deny('the developer does not write tests: test files belong to the tester (and are frozen after the baseline)');
      if (/\brm\b/.test(probe) && /\s-[a-zA-Z]*[rf]/.test(probe) && !/(node_modules|test-results|playwright-report|\/tmp\/)/.test(probe)) return deny('recursive/forced rm is not allowed');
    }
  }
  return null;
}

function decideWrite(input, st) {
  const ti = input.tool_input || {}; const f = ti.file_path || ti.notebook_path; if (!f) return null;
  const role = roleOf(input.agent_type);
  const abs = path.resolve(input.cwd || ROOT, f); const rel = path.relative(ROOT, abs);
  const deny = (reason) => ({ decision: 'deny', reason });
  if (rel.startsWith('..')) return null; // outside this repo: not ours to judge
  const top = rel.split(path.sep)[0];
  if (core.CONTROL_DIRS.includes(top) || core.CONTROL_FILES.includes(rel) || top === 'config' || top === 'docs' || rel === 'CLAUDE.md' || top === 'workspace')
    return deny(`${rel} is a protected control/server file: not editable by agents during a task`);
  const m = rel.match(/^\.aidev\/tasks\/([^/]+)\/code\/(.*)$/);
  if (top === '.aidev' && !m) return deny('.aidev state, approvals, evidence and baselines are written only by scripts/aidev.js');
  if (!m) return null; // ordinary file elsewhere in the repo: normal permission rules apply
  const inner = m[2];
  if (core.PROTECTED_IN_CODE.some((r) => r.test(inner))) return deny(`${inner} is a protected verification control (test config / fixtures / pipeline)`);
  if (!st || st.id !== m[1]) return deny('no matching active task for this worktree');
  const tsub = core.testsSubdir(); const isTest = inner === tsub || inner.startsWith(tsub + '/');
  if (!input.agent_type) return deny('the orchestrating session does not edit the worktree: delegate to the developer or tester agent');
  if (RO_ROLES.has(role)) return deny(`the ${role} agent is read-only`);
  if (role === 'developer') { if (isTest) return deny('the developer does not edit tests (they were written first and frozen)'); if (st.stage !== 'implement') return deny(`the developer may only edit code in the implement stage (stage is ${st.stage})`); return null; }
  if (role === 'tester') { if (!isTest) return deny('the tester edits only the tests folder'); if (st.stage !== 'tests') return deny(`tests can only change in the tests stage (stage is ${st.stage}); later changes need: aidev reopen tests`); return null; }
  return deny(`unknown agent role "${role}" may not edit the worktree`);
}

function decideTool(input) {
  const st = readState(); const t = input.tool_name;
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(t)) return decideWrite(input, st);
  if (t === 'Bash') return decideBash(input, st);
  return null;
}

function decideStop(input, st) {
  if (!st || core.TERMINAL.has(st.stage)) return null;
  if (input.stop_hook_active) return null;                       // loop guard
  if (core.WAITING.has(st.stage)) return null;                   // waiting for a human: legitimate stop
  if (st.blocked || st.paused) return null;                      // a recorded blocker / pause: legitimate stop
  if (st.running && (() => { try { process.kill(st.running.pid, 0); return true; } catch (e) { return false; } })()) return null;
  if (!core.WORKING.has(st.stage)) return null;                  // created/research/spec/plan: planning stages may always stop
  st.stageBlocks = st.stageBlocks || {}; const n = st.stageBlocks[st.stage] || 0;
  if (n >= 2) return null;                                       // never nag more than twice per stage
  st.stageBlocks[st.stage] = n + 1; core.saveState(st, { event: 'stop-blocked', stage: st.stage });
  return `Task ${st.id} is in the working stage "${st.stage}". Next: ${core.nextHint(st)}. If you cannot continue, record why with "node scripts/aidev.js block <reason>" (a failed mandatory check or a blocker), or "node scripts/aidev.js pause <reason>" when waiting for the human; then you may stop.`;
}

function handle(input) {
  const ev = input.hook_event_name;
  if (ev === 'PreToolUse') {
    const st = readState(); let pre = null;
    if (st) { try { pre = core.X.agentPre(st, input); } catch (e) { pre = null; } }   // budgets and the blocked state (scripts/aidev-p1.js)
    if (pre && pre.deny) { // a hook cannot kill an agent: refuse its tool call and, inside a subagent, ask its turn to end
      const o = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `aidev: ${pre.deny}` } };
      if (pre.stop && input.agent_type) { o.continue = false; o.stopReason = `aidev: ${pre.deny}`; }
      return o;
    }
    const d = decideTool(input);
    if (d && d.decision === 'deny') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `aidev: ${d.reason}` } };
    if (pre && pre.warn) return { systemMessage: pre.warn, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: pre.warn } };
    return null;
  }
  if (ev === 'SubagentStart') { const st = readState(); if (st && !core.TERMINAL.has(st.stage)) { try { core.X.agentStarted(st, input); } catch (e) { /* accounting must not break an agent */ } } return null; }
  if (ev === 'Stop') { const r = decideStop(input, readState()); return r ? { decision: 'block', reason: r } : null; }
  if (ev === 'SubagentStop') { const st = readState(); if (st && !core.TERMINAL.has(st.stage)) { try { core.X.agentStopHandle(st, input); } catch (e) { /* accounting must not break an agent */ } } return null; } // no state write per stop: the hook log has them, and stops by Claude Code's own internal agents are not ours
  if (ev === 'SessionStart') {
    const st = readState(); if (!st || core.TERMINAL.has(st.stage)) return null;
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `aidev: active task ${st.id} at stage "${st.stage}". Next: ${core.nextHint(st)}. Run "node scripts/aidev.js resume" first if the previous session was interrupted.` } };
  }
  return null;
}

function logDecision(input, out, note) { // append-only record of what the hook decided, per task (evidence that enforcement ran)
  try { const st = readState(); if (!st) return; const dd = core.dirs(st);
    const dec = out && out.hookSpecificOutput ? out.hookSpecificOutput.permissionDecision || 'context' : out && out.decision ? out.decision : 'allow';
    fs.appendFileSync(path.join(dd.task, 'hook-log.jsonl'), JSON.stringify({ t: new Date().toISOString(), ev: input.hook_event_name, tool: input.tool_name, agent: input.agent_type || null, decision: dec, note }) + '\n'); } catch (e) { /* logging must never break the hook */ }
}
function failClosed(input, why) { // a crashing hook must not become "allow everything" while a task is running
  let active = false; try { const st = readState(); active = !!(st && !core.TERMINAL.has(st.stage)); } catch (e) { active = true; }
  if (!active || input.hook_event_name !== 'PreToolUse') { process.stderr.write(`aidev-hook: ${why} (no active task: allowing)\n`); return null; }
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `aidev: the enforcement hook failed (${why}); refusing to run tools unchecked while a task is active. Run: node scripts/aidev.js selftest` } };
}
if (require.main === module) {
  let raw = ''; process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    let input = null, out = null;
    try { input = JSON.parse(raw || '{}'); out = handle(input); logDecision(input, out); }
    catch (e) { out = failClosed(input || { hook_event_name: /PreToolUse/.test(raw) ? 'PreToolUse' : 'PreToolUse' }, e.message); if (input) logDecision(input, out, 'hook error: ' + e.message); }
    if (out) process.stdout.write(JSON.stringify(out));
    process.exit(0);
  });
}
module.exports = { failClosed, handle, decideTool, decideBash, decideWrite, decideStop };
