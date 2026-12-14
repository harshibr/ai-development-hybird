#!/usr/bin/env node
// Before/after benchmark of the repeated-environment cost of a light-mode task, on a disposable fixture (real PostgreSQL or mongod,
// nested npm packages, real aidev CLI). Only the browser test runner is replaced by a stub that does the part that costs time in a
// real run: install the packages (cached when unchanged), start the stack, write a result file, stop the stack.
//
//   node test/bench/light-bench.js [--kind pg|mongo] [--runs 4] [--install-ms 0] [--platform <platform root to measure>]
//   --install-ms adds a SYNTHETIC postinstall delay to each package (the fixture's own install is milliseconds; a real npm ci is minutes)
//
// LIMITS: the browser test runner is a stub, so `aidev quick` is not measured; the install delay is synthetic; one machine, a few repetitions.
// Run it once against a copy of the platform BEFORE the change (git archive <commit> | tar -x -C <dir>, then --platform <dir>) and
// once against this tree. The fixture generator and the measurement are identical for both.
'use strict';
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const kind = arg('kind', 'pg'); const runs = Number(arg('runs', 4)); const platform = path.resolve(arg('platform', path.join(__dirname, '..', '..')));
process.env.AIDEV_PLATFORM_ROOT = platform;
const installMs = Number(arg('install-ms', 0)); if (installMs) process.env.AIDEV_FIXTURE_INSTALL_MS = String(installMs);
const fx = require('../helpers/p0-fixtures.js');
if (!fx.have[kind]) { console.log(JSON.stringify({ skipped: `no ${kind} tools on this machine` })); process.exit(0); }
const F = fx.platformRoot(kind); process.env.AIDEV_ROOT = F.ROOT;
const core = require(path.join(platform, 'scripts/aidev.js'));
const RUN = `#!/usr/bin/env bash
R="$(cd "$(dirname "$0")/.." && pwd)"; out=""; mode=all
for ((i=1;i<=$#;i++)); do a="\${!i}"; [ "$a" = "--json" ] && { j=$((i+1)); out="\${!j}"; }; [ "$a" = focus ] && mode=focus; done
bash "$R/scripts/app.sh" start >/dev/null 2>&1 || exit 4
[ -n "$out" ] && cp "$R/bench-result.json" "$out"
bash "$R/scripts/app.sh" stop >/dev/null 2>&1; exit 1
`;
for (const [f, body] of [['run-tests.sh', RUN], ['security-check.sh', '#!/usr/bin/env bash\nexit 0\n'], ['test-integrity.sh', '#!/usr/bin/env bash\nexit 0\n']]) { const p = path.join(F.ROOT, 'scripts', f); fs.rmSync(p, { force: true }); fs.writeFileSync(p, body); fs.chmodSync(p, 0o755); }
const res = { status: 'failed', summary: { tests: { passed: 0, failed: 1, skipped: 0 } }, steps: [{ name: 'pw', status: 'failed' }], tests: [{ file: 'api/x.spec.js', title: 'x works', status: 'failed', error: 'Error: expect(received).toBe(expected)\n\nExpected: 200\nReceived: 404' }] };
fs.writeFileSync(path.join(F.ROOT, 'bench-result.json'), JSON.stringify(res));
const cli = (args) => { const t = Date.now(); const r = fx.cli(F, args); return { s: (Date.now() - t) / 1000, code: r.code, out: r.out }; };
(async () => {
  const T = await fx.makeTask(core, F, { stage: 'preflight', id: 't-bench' });
  const out = { platform, kind, runs, installMs, node: process.version };
  const pf = cli(['preflight']); out.preflightS = pf.s; if (pf.code !== 0) { console.log(JSON.stringify({ ...out, error: pf.out.slice(-600) })); fx.stopAll(F); process.exit(1); }
  fs.mkdirSync(path.join(T.dir, 'code/tests/api'), { recursive: true }); fs.writeFileSync(path.join(T.dir, 'code/tests/api/x.spec.js'), "test('x works', () => {});\n");
  const fileSha = core.sha(fs.readFileSync(path.join(T.dir, 'code/tests/api/x.spec.js')));
  const set = { frozenAt: 'x', baseSha: F.base, files: [{ path: 'api/x.spec.js', sha256: fileSha }], specFiles: ['api/x.spec.js'], expectations: [{ file: 'api/x.spec.js', kind: 'behavior', reason: 'new' }] }; set.hash = core.sha(`api/x.spec.js\0${fileSha}`);
  fs.writeFileSync(path.join(T.dir, 'testset.json'), JSON.stringify(set));
  const sp = path.join(T.dir, 'state.json'); const st = JSON.parse(fs.readFileSync(sp, 'utf8')); st.stage = 'baseline'; st.controls = core.controlsManifest().hash; fs.writeFileSync(sp, JSON.stringify(st));
  out.baselineVerifyS = []; out.verdicts = [];
  for (let i = 0; i < runs; i++) { const r = cli(['baseline-verify']); out.baselineVerifyS.push(r.s); out.verdicts.push(/red_for_expected_reason|accepted/.test(r.out) ? 'ok' : (r.out.match(/baseline: (\w+)/) || [0, '?'])[1]); }
  out.totalS = +(out.preflightS + out.baselineVerifyS.reduce((a, b) => a + b, 0)).toFixed(2);
  fx.stopAll(F); console.log(JSON.stringify(out)); fs.rmSync(F.ROOT, { recursive: true, force: true });
})();
