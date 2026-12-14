// Hybrid staging release: connects a COMPLETED, verified aidev task to the existing scripts/release.sh.
//   aidev release-prep [taskId] [--fetch]   local checks + release request (no credentials needed; --fetch is for the human)
//   aidev approve release-staging [taskId]  typed in a terminal, bound to the exact request
//   aidev release staging [taskId] [--recover]   human terminal only: commits harness separately, applies the patch, runs release.sh
//   aidev release-report [taskId] [--wait N]     human terminal (uses gh): CI + deployment + staging tests + deployed commit
// Reuses release.sh / branch-setup.sh / the project's pipeline UNCHANGED. Nothing here talks to Coolify or hosting.
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const http = require('http');
const https = require('https');

module.exports = function register(core) {
  const { C, ROOT, PROJECT, git, fail, sha, readJSON, writeJSON, dirs, taskDir, loadState, activeId, saveState, validApproval, recordApproval, controlsManifest, treeFingerprint, effectiveConfig, NOISE, testsSubdir, now } = core;

  const relDir = (st) => path.join(taskDir(st.id), 'release');
  const journalPath = (st) => path.join(relDir(st), 'journal.json');
  const taskFor = (a, i) => { const id = a._[i] || activeId(); if (!id) fail('no task given and none active'); return loadState(id); };
  const stagingBranch = () => { const b = effectiveConfig().STAGING_BRANCH || 'staging'; if (!/^[A-Za-z0-9._\/-]+$/.test(b)) fail('unsafe staging branch name'); return b; };
  const tryGit = (dir, args) => git(dir, args, { allowFail: true });
  const needTty = (what) => { if (!process.stdin.isTTY || !process.stdout.isTTY) fail(`${what} needs a human at a terminal (no TTY here). Run it yourself in your own terminal.`); };
  const blobOf = (p) => tryGit(PROJECT, ['hash-object', '--', p]);
  const ask = (q) => new Promise((res) => { const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (x) => { rl.close(); res(x.trim()); }); });
  const isHarness = (p) => /^(\.github\/)/.test(p) || p.startsWith('tests/') || p.startsWith(testsSubdir() + '/');

  // ------------------------------------------------------------ is the task releasable at all?
  function verifyReleasable(st) {
    const p = []; const d = dirs(st);
    if (st.stage !== 'completed') p.push(`task is "${st.stage}", not completed: only completed, verified tasks can be released`);
    const rec = readJSON(path.join(d.task, 'recover.json')); const pf = path.join(d.task, 'final.patch');
    if (!rec || !fs.existsSync(pf)) { p.push('no preserved patch (final.patch / recover.json): the task was not completed through "aidev complete"'); return { problems: p, rec: null }; }
    const patchSha = sha(fs.readFileSync(pf, 'utf8'));
    if (patchSha !== rec.patchSha256 || (st.patch && st.patch.sha256 !== patchSha)) p.push('final.patch was modified after the task was completed (hash mismatch)');
    const fin = validApproval(st, 'final');
    if (!fin) p.push('the final approval is missing, revoked, or no longer matches the report (report.json changed)');
    else if (fin.method !== 'tty') p.push(`the final approval was "${fin.method}", not typed in a terminal`);
    const rep = readJSON(path.join(d.task, 'report.json'));
    if (!rep) p.push('report.json missing');
    else {
      if (!rep.gate || rep.gate.ok !== true) p.push('the recorded completion gate was not satisfied');
      const bad = ((rep.gate && rep.gate.items) || []).filter((i) => i.mandatory && !['passed', 'not_applicable'].includes(i.status));
      if (bad.length) p.push('mandatory verification not passed: ' + bad.map((i) => `${i.name}=${i.status}`).join(', '));
      if (rep.fingerprint !== rec.fingerprint) p.push('the patch fingerprint differs from the verified code fingerprint in the report');
      if (rep.security && rep.security.clean === false) p.push(`not security-clean: ${rep.security.preExisting} pre-existing high/critical dependency advisory(ies) remain (approved LOCAL debt). The task is not release-ready; staging runs its own strict audit`);
    }
    if (st.controls !== controlsManifest().hash) p.push('platform controls (scripts/plugin/settings) changed since this task was verified: re-verify the task under the current controls');
    return { problems: p, rec };
  }

  // ------------------------------------------------------------ what is in the project checkout?
  function classify(rec) {
    const snap = new Map((rec.snapshot || []).map((x) => [x.path, x.blob]));
    const out = { harness: [], carried: [], unrelated: [], staged: [] };
    const raw = git(PROJECT, ['status', '--porcelain', '-uall', '-z'], { raw: true }).stdout || '';
    for (const ent of raw.split('\0').filter(Boolean)) {
      const X = ent[0]; const p = ent.slice(3); if (NOISE.test(p)) continue;
      if (X !== ' ' && X !== '?') { out.staged.push(p); continue; }
      if (X === '?' && snap.has(p) && blobOf(p) === snap.get(p)) (isHarness(p) ? out.harness : out.carried).push(p);
      else out.unrelated.push(`${p} (${ent.slice(0, 2).trim() === '??' ? 'new, not part of the task baseline' : 'modified'})`);
    }
    for (const k of Object.keys(out)) out[k].sort();
    return out;
  }
  function probe(st, rec, cls) { // rebuild exactly what the release will do, in a throw-away worktree
    const dir = path.join(relDir(st), 'probe'); fs.rmSync(dir, { recursive: true, force: true });
    git(PROJECT, ['worktree', 'add', '-q', '--detach', dir, 'HEAD']);
    try {
      for (const f of cls.harness) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.copyFileSync(path.join(PROJECT, f), path.join(dir, f)); }
      if (cls.harness.length) { git(dir, ['add', '--', ...cls.harness]); git(dir, ['-c', 'user.name=aidev', '-c', 'user.email=aidev@localhost', 'commit', '-q', '-m', 'probe']); }
      const r = cp.spawnSync('git', ['-C', dir, 'apply', '--whitespace=nowarn', path.join(taskDir(st.id), 'final.patch')], { encoding: 'utf8' });
      if (r.status !== 0) return { ok: false, error: 'patch does not apply to the staging checkout: ' + (r.stderr || '').trim().split('\n')[0] };
      const fp = treeFingerprint(dir);
      return fp === rec.fingerprint ? { ok: true } : { ok: false, error: 'the patched tree differs from the verified tree (fingerprint mismatch)' };
    } finally { git(PROJECT, ['worktree', 'remove', '--force', dir], { allowFail: true, raw: true }); fs.rmSync(dir, { recursive: true, force: true }); git(PROJECT, ['worktree', 'prune'], { allowFail: true, raw: true }); }
  }
  function buildRequest(st) {
    const { problems, rec } = verifyReleasable(st); const p = [...problems];
    if (!rec) return { request: null, hash: null, problems: p };
    if (!fs.existsSync(path.join(PROJECT, '.git'))) { p.push('no project loaded in workspace/code'); return { request: null, hash: null, problems: p }; }
    const branch = stagingBranch(); const cur = tryGit(PROJECT, ['rev-parse', '--abbrev-ref', 'HEAD']); const head = tryGit(PROJECT, ['rev-parse', 'HEAD']);
    if (cur !== branch) p.push(`the project is on "${cur}", not "${branch}" (run scripts/branch-setup.sh; if that moves the branch, re-verify)`);
    if (st.project && head !== st.project.head) p.push(`the project checkout moved since the task started (${(st.project.head || '').slice(0, 8)} -> ${head.slice(0, 8)}): the verified patch is for the old baseline; start a fresh task`);
    const tip = tryGit(PROJECT, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${branch}`]);
    if (tip && tryGit(PROJECT, ['rev-list', '--count', `${tip}..HEAD`]) !== '0') p.push(`the local ${branch} has commits that are not on origin/${branch}: they were not verified by this task`);
    const main = tryGit(PROJECT, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '') || 'main';
    if (tryGit(PROJECT, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${main}`]) && git(PROJECT, ['merge-base', '--is-ancestor', `origin/${main}`, 'HEAD'], { allowFail: true, raw: true }).status !== 0)
      p.push(`origin/${main} has commits that ${branch} lacks: branch-setup would merge them automatically (unverified changes). A human must reconcile, then the task must be re-verified`);
    const cls = classify(rec);
    if (cls.staged.length) p.push('files are staged in the project checkout: ' + cls.staged.join(', '));
    if (cls.unrelated.length) p.push('the project checkout has changes that are not part of this task (release.sh would commit them with "git add -A"): ' + cls.unrelated.join(', '));
    const clash = rec.files.filter((f) => cls.carried.includes(f)); if (clash.length) p.push('the patch touches carried-over files that are not part of the harness: ' + clash.join(', '));
    let pr = { ok: false, error: 'not checked' };
    if (!p.length) pr = probe(st, rec, cls); if (!p.length && !pr.ok) p.push(pr.error);
    const request = { v: 1, task: st.id, title: st.title, patchSha256: rec.patchSha256, fingerprint: rec.fingerprint, files: rec.files, baseSha: rec.baseSha, projectHead: head, branch, stagingTip: tip, harness: cls.harness.map((f) => ({ path: f, blob: blobOf(f) })), carried: cls.carried, message: `AI: ${String(st.title).replace(/\s+/g, ' ').slice(0, 72)} [${st.id}]` };
    return { request, hash: sha(JSON.stringify(request)), problems: p, cls };
  }
  const showRequest = (r) => [`task      ${r.request.task}`, `message   ${r.request.message}`, `branch    ${r.request.branch}  (approved staging tip: ${r.request.stagingTip ? r.request.stagingTip.slice(0, 10) : 'none yet, the branch will be created'})`,
    `patch     ${r.request.patchSha256.slice(0, 12)}  ${r.request.files.length} file(s): ${r.request.files.join(', ')}`,
    `harness   ${r.request.harness.length ? 'SEPARATE first commit "chore: add aidev test harness and CI workflow": ' + r.request.harness.map((h) => h.path).join(', ') : 'none to commit'}`,
    `carried   ${r.request.carried.length ? 'left uncommitted (not released): ' + r.request.carried.join(', ') : 'none'}`, `request   ${r.hash.slice(0, 12)}`].join('\n');

  C['release-prep'] = (a) => {
    const st = taskFor(a, 0);
    if (a.fetch) { needTty('release-prep --fetch'); const f = git(PROJECT, ['fetch', '-q', 'origin'], { allowFail: true, raw: true }); if (f.status !== 0) fail('cannot reach GitHub (git fetch failed): ' + (f.stderr || '').trim()); }
    const r = buildRequest(st); fs.mkdirSync(relDir(st), { recursive: true });
    writeJSON(path.join(relDir(st), 'request.json'), { createdAt: now(), hash: r.hash, request: r.request, problems: r.problems });
    if (r.problems.length) { console.log('NOT RELEASABLE:\n  - ' + r.problems.join('\n  - ')); process.exitCode = 1; return; }
    console.log('release request ready (nothing was changed in the project checkout):\n' + showRequest(r) + `\nnext: the human runs  node scripts/aidev.js approve release-staging ${st.id}  then  node scripts/aidev.js release staging ${st.id}`);
  };

  const validRelease = (st, hash) => (st.approvals || []).filter((x) => x.kind === 'release-staging' && !x.revoked).filter((x) => x.hash === hash && x.method === 'tty').pop() || null;
  const origApprove = C.approve;
  C.approve = async (a) => {
    if (a._[0] !== 'release-staging') return origApprove(a);
    if (a.attest) fail('a staging release approval must be typed in a terminal; --attest is not accepted');
    const st = taskFor(a, 1); const r = buildRequest(st);
    if (r.problems.length) fail('not releasable:\n  - ' + r.problems.join('\n  - '));
    console.log('--- release-staging request ---\n' + showRequest(r) + '\n---');
    const ok = await recordApproval(st, 'release-staging', r.hash, a); if (!ok) process.exit(1);
    saveState(st, { event: 'approved', kind: 'release-staging', method: 'tty' }); console.log('release to staging approved (nothing pushed yet).');
  };

  // ------------------------------------------------------------ the release (journalled, recoverable)
  const excludeFile = () => path.resolve(PROJECT, git(PROJECT, ['rev-parse', '--git-path', 'info/exclude']));
  const BEGIN = '# aidev-release begin'; const END = '# aidev-release end';
  const setExclude = (paths) => { const f = excludeFile(); clearExclude(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, `${BEGIN}\n${paths.map((x) => '/' + x.replace(/[*?\[\]\\]/g, '\\$&')).join('\n')}\n${END}\n`); };
  const clearExclude = () => { const f = excludeFile(); if (!fs.existsSync(f)) return; const t = fs.readFileSync(f, 'utf8').replace(new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`, 'g'), '\n'); fs.writeFileSync(f, t); };
  const J = (st, patch) => { const j = { ...(readJSON(journalPath(st)) || {}), ...patch, updatedAt: now() }; fs.mkdirSync(relDir(st), { recursive: true }); writeJSON(journalPath(st), j); return j; };
  const GUARD = (tip, pre, branch) => `#!/bin/sh
# aidev release guard: refuses any push that is not exactly the approved release on top of the approved staging tip
APPROVED='${tip}'; PRE='${pre}'; BRANCH='${branch}'
while read lref lsha rref rsha; do
  [ "$rref" = "refs/heads/$BRANCH" ] || { echo "aidev: a release may only push $BRANCH (tried $rref)" >&2; exit 1; }
  case "$lsha" in 0000000000000000000000000000000000000000) echo "aidev: deleting branches is not allowed" >&2; exit 1;; esac
  cur=$(git ls-remote "$1" "refs/heads/$BRANCH" | cut -f1)
  [ "$cur" = "$APPROVED" ] || { echo "aidev: remote $BRANCH changed since approval (now \${cur:-none}, approved \${APPROVED:-none}). NOTHING pushed: run release-prep and approve again." >&2; exit 1; }
  git merge-base --is-ancestor "$PRE" "$lsha" || { echo "aidev: release does not build on the approved checkout" >&2; exit 1; }
  [ -z "$(git rev-list --merges "$PRE..$lsha")" ] || { echo "aidev: merge commit found: unverified remote changes would be pushed" >&2; exit 1; }
  [ "$(git rev-list --count "$PRE..$lsha")" -le 2 ] || { echo "aidev: more commits than approved" >&2; exit 1; }
done
exit 0
`;
  function rollback(st) { // back to exactly "harness present, nothing of the feature": never touches anything that was pushed
    const j = readJSON(journalPath(st)) || {}; const pf = path.join(taskDir(st.id), 'final.patch');
    if (!j.preHead) return 'nothing to roll back';
    clearExclude();
    git(PROJECT, ['reset', '-q', '--mixed', j.preHead]);
    const rev = cp.spawnSync('git', ['-C', PROJECT, 'apply', '-R', '--check', pf], { encoding: 'utf8' });
    if (rev.status === 0) git(PROJECT, ['apply', '-R', pf]);
    J(st, { state: 'rolled_back' });
    return 'rolled back to the state before the release (harness files untouched, feature changes removed from the checkout, nothing pushed)';
  }
  async function recover(st) {
    const j = readJSON(journalPath(st)); if (!j) return console.log('no release in progress for this task');
    if (j.state === 'pushed') return console.log(`nothing to recover: already pushed ${j.pushedSha}`);
    if (j.state === 'rolled_back') return console.log('already rolled back');
    needTty('recovery');
    const head = tryGit(PROJECT, ['rev-parse', 'HEAD']);
    if (head !== j.preHead) { // a commit exists: did the push happen?
      const r = git(PROJECT, ['ls-remote', 'origin', `refs/heads/${j.branch}`], { allowFail: true, raw: true });
      if (r.status !== 0) fail('cannot ask GitHub whether the push happened (network/login). Fix that and run --recover again; nothing was changed.');
      if ((r.stdout || '').split('\t')[0] === head) { J(st, { state: 'pushed', pushedSha: head }); clearExclude(); return console.log(`the push DID happen (${head}). Run: node scripts/aidev.js release-report ${st.id}`); }
    }
    console.log(rollback(st));
  }
  C.release = async (a) => {
    if (a._[0] !== 'staging') fail('usage: aidev release staging [taskId] [--recover]   (production and rollback stay with scripts/release.sh)');
    const st = taskFor(a, 1);
    if (a.recover) return recover(st);
    needTty('releasing');
    const j0 = readJSON(journalPath(st));
    if (j0 && j0.state === 'pushed') fail(`already released (${j0.pushedSha}). Use release-report.`);
    if (j0 && !['rolled_back'].includes(j0.state)) fail(`an earlier release of this task stopped at "${j0.state}". Run: node scripts/aidev.js release staging ${st.id} --recover`);
    const f = git(PROJECT, ['fetch', '-q', 'origin'], { allowFail: true, raw: true }); if (f.status !== 0) fail('cannot reach GitHub (git fetch failed); nothing was changed: ' + (f.stderr || '').trim());
    const r = buildRequest(st);
    if (r.problems.length) fail('not releasable (nothing was changed):\n  - ' + r.problems.join('\n  - '));
    const saved = readJSON(path.join(relDir(st), 'request.json'));
    const appr = validRelease(st, r.hash);
    if (!appr) {
      const was = saved && saved.request ? Object.keys(r.request).filter((k) => JSON.stringify(r.request[k]) !== JSON.stringify(saved.request[k])) : [];
      fail('no valid terminal approval for exactly this release' + (was.length ? `. Changed since the request: ${was.join(', ')} (e.g. the remote staging tip moved)` : '') + `. Run release-prep and approve release-staging again.`);
    }
    console.log(showRequest(r));
    const want = `RELEASE ${r.hash.slice(0, 8)}`;
    if ((await ask(`Type exactly "${want}" to commit and push to origin/${r.request.branch}: `)) !== want) fail('not confirmed; nothing was changed');
    const rec = readJSON(path.join(taskDir(st.id), 'recover.json')); const pf = path.join(taskDir(st.id), 'final.patch'); const q = r.request;
    const hook = path.join(relDir(st), 'hooks'); fs.mkdirSync(hook, { recursive: true });
    for (const v of [q.stagingTip, q.projectHead]) if (v && !/^[0-9a-f]{40}$/.test(v)) fail('unexpected commit id');
    fs.writeFileSync(path.join(hook, 'pre-push'), GUARD(q.stagingTip, q.projectHead, q.branch), { mode: 0o755 });
    let j = J(st, { state: 'started', preHead: q.projectHead, branch: q.branch, request: r.hash, startedAt: now(), pushedSha: null });
    try {
      setExclude(q.carried);
      if (q.harness.length) { // 1. initial setup, committed on its own
        git(PROJECT, ['add', '--', ...q.harness.map((h) => h.path)]);
        git(PROJECT, ['commit', '-q', '-m', 'chore: add aidev test harness and CI workflow (initial project setup)']); j = J(st, { state: 'harness_committed' });
      }
      const afterHarness = tryGit(PROJECT, ['rev-parse', 'HEAD']); // anything beyond this commit is the release.sh feature commit
      const ap = cp.spawnSync('git', ['-C', PROJECT, 'apply', '--whitespace=nowarn', pf], { encoding: 'utf8' });
      if (ap.status !== 0) fail('patch application failed: ' + (ap.stderr || '').trim());
      j = J(st, { state: 'patch_applied' });
      const dirty = git(PROJECT, ['status', '--porcelain', '-uall', '-z'], { raw: true }).stdout.split('\0').filter(Boolean).map((e) => e.slice(3)).filter((x) => !NOISE.test(x)).sort();
      if (JSON.stringify(dirty) !== JSON.stringify([...rec.files].sort())) fail('after applying the patch the checkout contains files other than the approved ones: ' + dirty.filter((x) => !rec.files.includes(x)).join(', '));
      if (treeFingerprint(PROJECT) !== rec.fingerprint) fail('after applying the patch the tree does not match the verified fingerprint');
      j = J(st, { state: 'releasing' });
      const rs = cp.spawnSync(path.join(ROOT, 'scripts/release.sh'), ['staging', '-m', q.message], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hook } });
      if (rs.status !== 0) { J(st, { state: tryGit(PROJECT, ['rev-parse', 'HEAD']) !== afterHarness ? 'committed_not_pushed' : 'patch_applied' }); fail(`scripts/release.sh failed (exit ${rs.status}); NOTHING was pushed. Review the output above, then run: node scripts/aidev.js release staging ${st.id} --recover (restores the checkout), fix the cause and prepare again.`); }
      const head = tryGit(PROJECT, ['rev-parse', 'HEAD']); const rem = git(PROJECT, ['ls-remote', 'origin', `refs/heads/${q.branch}`], { allowFail: true, raw: true });
      if (rem.status !== 0 || (rem.stdout || '').split('\t')[0] !== head) { J(st, { state: 'committed_not_pushed' }); fail('release.sh reported success but origin/' + q.branch + ' is not at ' + head.slice(0, 8) + '. Run --recover.'); }
      const merges = tryGit(PROJECT, ['rev-list', '--merges', `${q.projectHead}..${head}`]);
      J(st, { state: 'pushed', pushedSha: head, pushedAt: now(), warnings: merges ? ['a merge commit is part of the pushed history'] : [] });
      clearExclude();
      console.log(`\nPUSHED ${head} to origin/${q.branch}. This does NOT mean it works: GitHub Actions and Coolify now run on their own.\nNext: node scripts/aidev.js release-report ${st.id} [--wait 20]`);
    } catch (e) {
      const jj = readJSON(journalPath(st)) || {};
      if (jj.state !== 'pushed') { if (['started', 'harness_committed', 'patch_applied'].includes(jj.state)) { try { console.error(rollback(st)); } catch (x) { console.error('automatic rollback failed: ' + x.message + `. Run: node scripts/aidev.js release staging ${st.id} --recover`); } } clearExclude(); }
      throw e;
    }
  };

  // ------------------------------------------------------------ the honest report
  function gh(args) { const r = cp.spawnSync('gh', args, { cwd: PROJECT, encoding: 'utf8', timeout: 60000 }); return r.error || r.status !== 0 ? { ok: false, err: r.error ? r.error.message : (r.stderr || '').trim() } : { ok: true, out: r.stdout }; }
  const ghJson = (args) => { const r = gh(args); if (!r.ok) return { ok: false, err: r.err }; try { return { ok: true, data: JSON.parse(r.out) }; } catch (e) { return { ok: false, err: 'unreadable gh output' }; } };
  const fetchJson = (url) => new Promise((res) => {
    let u; try { u = new URL(url); } catch (e) { return res({ ok: false, err: 'bad URL' }); }
    const req = (u.protocol === 'https:' ? https : http).get(u, { timeout: 15000 }, (r) => { let b = ''; r.on('data', (c) => { b += c; if (b.length > 1e6) r.destroy(); }); r.on('end', () => { if (r.statusCode >= 400) return res({ ok: false, err: `HTTP ${r.statusCode}` }); try { res({ ok: true, data: JSON.parse(b) }); } catch (e) { res({ ok: true, data: null }); } }); });
    req.on('timeout', () => { req.destroy(); res({ ok: false, err: 'timeout' }); }); req.on('error', (e) => res({ ok: false, err: e.message }));
  });
  async function gather(st, j) {
    const sha1 = j.pushedSha; const branch = j.branch; const R = { sha: sha1, checks: {}, notes: [] };
    const set = (k, status, detail) => { R.checks[k] = { status, detail }; };
    // CI
    const runs = ghJson(['run', 'list', '--branch', branch, '--commit', sha1, '--limit', '50', '--json', 'databaseId,workflowName,status,conclusion,url']);
    let deployRun = null;
    if (!runs.ok) { set('ci', 'unknown', 'cannot read GitHub Actions: ' + runs.err); set('deploy_job', 'unknown', 'GitHub unreadable'); set('staging_tests', 'unknown', 'GitHub unreadable'); }
    else {
      const latest = {}; for (const r of runs.data) if (!latest[r.workflowName] || r.databaseId > latest[r.workflowName].databaseId) latest[r.workflowName] = r;
      const ws = Object.values(latest); R.workflows = ws.map((w) => ({ name: w.workflowName, status: w.status, conclusion: w.conclusion, url: w.url }));
      if (!ws.length) { set('ci', 'pending', 'no GitHub Actions run found for this commit yet'); set('deploy_job', 'pending', 'no run yet'); set('staging_tests', 'pending', 'no run yet'); }
      else {
        const bad = ws.filter((w) => w.status === 'completed' && !['success', 'skipped', 'neutral'].includes(w.conclusion));
        const open = ws.filter((w) => w.status !== 'completed'); const skipped = ws.filter((w) => w.status === 'completed' && w.conclusion === 'skipped');
        if (bad.length) set('ci', 'failed', bad.map((w) => `${w.workflowName}: ${w.conclusion}`).join('; '));
        else if (open.length) set('ci', 'pending', open.map((w) => `${w.workflowName}: ${w.status}`).join('; '));
        else if (skipped.length) set('ci', 'skipped', skipped.map((w) => w.workflowName + ' skipped').join('; '));
        else set('ci', 'success', ws.map((w) => `${w.workflowName}: success`).join('; '));
        deployRun = ws[0];
        const jobs = ghJson(['run', 'view', String(deployRun.databaseId), '--json', 'jobs']);
        const jl = jobs.ok ? (jobs.data.jobs || []) : null;
        const dj = jl && jl.find((x) => /deploy.?staging/i.test(x.name));
        const jstat = (x) => !x ? 'unknown' : x.status !== 'completed' ? 'pending' : x.conclusion === 'success' ? 'success' : x.conclusion === 'skipped' ? 'skipped' : 'failed';
        if (!jl) { set('deploy_job', 'unknown', 'cannot read jobs: ' + jobs.err); set('staging_tests', 'unknown', 'jobs unreadable'); }
        else if (!dj) { set('deploy_job', 'skipped', 'the pipeline has no deploy-staging job (project pipeline missing it?)'); set('staging_tests', 'skipped', 'no staging test job'); }
        else {
          const s = jstat(dj); const wait = (dj.steps || []).find((x) => /wait for the deploy/i.test(x.name)); const tests = (dj.steps || []).find((x) => /FULL tests on the real staging/i.test(x.name));
          set('deploy_job', s, s === 'skipped' ? 'deploy-staging skipped (repository variable STAGING_URL not set, or the branch condition was false)' : `deploy-staging ${dj.conclusion || dj.status}${wait ? `; wait step: ${wait.conclusion || wait.status}` : ''}`);
          if (s === 'skipped') set('staging_tests', 'skipped', 'staging tests did not run');
          else if (tests) { const ts = jstat({ status: tests.status, conclusion: tests.conclusion }); set('staging_tests', ts, `staging API+browser tests: ${tests.conclusion || tests.status}`); }
          else set('staging_tests', s === 'success' ? 'unknown' : s, 'the staging tests step was not found in the job');
        }
      }
    }
    // deployed commit
    const vars = ghJson(['variable', 'list', '--json', 'name,value']); const v = {}; if (vars.ok) for (const x of vars.data) v[x.name] = x.value;
    const cfg = effectiveConfig(); const site = v.STAGING_URL || cfg.STAGING_URL || ''; const api = v.STAGING_API_URL || cfg.STAGING_API_URL || site;
    if (vars.ok && !v.STAGING_URL) R.notes.push('repository variable STAGING_URL is not set: the pipeline skips staging deployment checks and tests');
    if (!site) set('deployed_commit', 'unverified', 'no staging URL is configured (scripts/connect-hosting.sh --staging <url>)');
    else {
      const url = api.replace(/\/$/, '') + (cfg.HEALTH_PATH && cfg.HEALTH_PATH !== '/' ? cfg.HEALTH_PATH : '/api/health'); const h = await fetchJson(url);
      if (!h.ok) set('deployed_commit', 'unverified', `staging health check failed: ${h.err} (${url})`);
      else {
        const got = h.data && [h.data.commit, h.data.sha, h.data.gitCommit, h.data.git_sha].find((x) => typeof x === 'string' && x);
        if (!got) { set('deployed_commit', 'unverified', `${url} reports no commit field, so the deployed version cannot be proven`); R.notes.push('Project-specific improvement needed: expose the running commit in the health response, e.g. {"status":"ok","commit":"<git sha>"} (set from a build argument or GIT_COMMIT at deploy time).'); }
        else if (!/^[0-9a-f]{7,40}$/i.test(got)) set('deployed_commit', 'unverified', `health reports "${got}", which is not a git commit id`);
        else if (sha1.toLowerCase().startsWith(got.toLowerCase())) set('deployed_commit', 'success', `staging runs ${got.slice(0, 10)} = pushed ${sha1.slice(0, 10)}`);
        else {
          const rel = ghJson(['api', `repos/{owner}/{repo}/compare/${got}...${sha1}`]); const rs = rel.ok && rel.data.status;
          if (rs === 'ahead') set('deployed_commit', 'pending', `staging still runs the older ${got.slice(0, 10)}; the pushed ${sha1.slice(0, 10)} is not deployed yet`);
          else set('deployed_commit', 'failed', `staging runs ${got.slice(0, 10)}, NOT the pushed ${sha1.slice(0, 10)}${rs ? ` (relation: ${rs})` : ''}`);
        }
      }
    }
    const c = R.checks; const all = ['ci', 'deploy_job', 'staging_tests', 'deployed_commit'].map((k) => c[k].status);
    R.overall = all.every((x) => x === 'success') ? 'success' : all.includes('failed') ? 'failed' : 'incomplete';
    R.reasons = Object.entries(c).filter(([, x]) => x.status !== 'success').map(([k, x]) => `${k}: ${x.status} (${x.detail})`);
    if (c.deployed_commit.status === 'success' && ['failed', 'pending', 'skipped', 'unknown'].includes(c.ci.status)) R.notes.push(`DEPLOYED WITH CI ${c.ci.status.toUpperCase()}: Coolify deployed this commit independently of the GitHub Actions result (accepted limitation of the staging MVP). Do not promote it. Roll back yourself if needed: scripts/release.sh rollback staging (preview first).`);
    return R;
  }
  C['release-report'] = async (a) => {
    const st = taskFor(a, 0); const j = readJSON(journalPath(st));
    if (!j || j.state !== 'pushed' || !j.pushedSha) fail('nothing was pushed for this task (journal state: ' + (j ? j.state : 'none') + ')');
    needTty('release-report (it uses your GitHub login)');
    const deadline = Date.now() + (Number(a.wait) || 0) * 60000; let R;
    for (;;) { R = await gather(st, j); const pending = Object.values(R.checks).some((x) => x.status === 'pending'); if (!pending || Date.now() >= deadline) break; await new Promise((r) => setTimeout(r, 15000)); }
    const icon = { success: 'PASS', failed: 'FAIL', pending: 'PENDING', skipped: 'SKIPPED', unverified: 'UNVERIFIED', unknown: 'UNKNOWN' };
    const md = [`# Staging release report: ${st.title}`, '', `- task \`${st.id}\`, pushed commit \`${R.sha}\` to \`${j.branch}\` at ${j.pushedAt}`, `- **OVERALL: ${R.overall.toUpperCase()}**` + (R.overall === 'success' ? '' : ' (success requires CI, the deploy job, staging tests and the exact deployed commit to ALL pass)'), '',
      '| check | result | detail |', '|---|---|---|', ...Object.entries(R.checks).map(([k, x]) => `| ${k} | ${icon[x.status]} | ${String(x.detail).replace(/\|/g, '/')} |`), '', ...(R.workflows ? ['## Workflows', ...R.workflows.map((w) => `- ${w.name}: ${w.status}/${w.conclusion || '-'} ${w.url || ''}`), ''] : []), ...(R.notes.length ? ['## Notes', ...R.notes.map((n) => '- ' + n), ''] : []), '_Simulated or real: this report only states what GitHub and the staging URL answered at generation time._', ''].join('\n');
    writeJSON(path.join(relDir(st), 'report.json'), { generatedAt: now(), ...R }); fs.writeFileSync(path.join(relDir(st), 'report.md'), md); console.log(md);
    if (R.overall !== 'success') process.exitCode = 1;
  };
  core.releaseInternals = { verifyReleasable, buildRequest, classify, rollback, gather, validRelease };
};
