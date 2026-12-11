#!/usr/bin/env node
// Structured test results for scripts/run-tests.sh --json. Node, no dependencies.
// Statuses (never collapsed into "pass"): passed | failed | skipped | not_executed | not_applicable | inconclusive
//   scripts/aidev-results.js suite <steps.tsv> <out.json> <suite> <target> <url> <playwright-json-dir>
'use strict';
const fs = require('fs');
const path = require('path');

const ANSI = /\x1b\[[0-9;]*m/g;
const STATUSES = ['passed', 'failed', 'skipped', 'not_executed', 'not_applicable', 'inconclusive'];

function mapPw(s) { // Playwright's per-test status -> ours
  if (s === 'expected') return 'passed';
  if (s === 'unexpected') return 'failed';
  if (s === 'skipped') return 'skipped';
  if (s === 'flaky') return 'failed'; // retries are 0 here; a flaky test must not look green
  return 'inconclusive';
}

function flattenPw(json) {
  const out = [];
  const walk = (suite, file) => {
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        const last = (t.results || [])[(t.results || []).length - 1] || {};
        // Playwright keeps the first error in `error` and ALL of them (incl. the locator "waiting for ..." detail) in `errors`
        const msgs = [last.error, ...(last.errors || [])].filter((e) => e && e.message).map((e) => String(e.message).replace(ANSI, ''));
        const err = [...new Set(msgs)].join('\n');
        out.push({
          file: spec.file || file || suite.file || '',
          title: spec.title,
          project: t.projectName || '',
          status: mapPw(t.status),
          rawStatus: last.status || t.status,
          error: err.slice(0, 2500),
        });
      }
    }
    for (const s of suite.suites || []) walk(s, s.file || file);
  };
  for (const s of json.suites || []) walk(s, s.file);
  return out;
}

function summarize(items) {
  const sum = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const i of items) sum[i.status] = (sum[i.status] || 0) + 1;
  return sum;
}

function overall(steps, tests) {
  const all = [...steps, ...tests].map((x) => x.status);
  if (!steps.length) return 'inconclusive'; // nothing ran (e.g. the app never started)
  if (all.includes('failed')) return 'failed';
  if (all.includes('inconclusive')) return 'inconclusive';
  if (all.includes('not_executed')) return 'not_executed';
  if (all.includes('skipped')) return 'skipped';
  if (all.every((s) => s === 'not_applicable')) return 'not_applicable';
  return 'passed';
}

function buildSuite(tsv, outFile, suite, target, url, pwDir) {
  const steps = (fs.existsSync(tsv) ? fs.readFileSync(tsv, 'utf8') : '')
    .split('\n').filter(Boolean).map((l) => {
      const [name, cmd, exit, status] = l.split('\t');
      return { name, cmd, exit: exit === '' ? null : Number(exit), status };
    });
  let tests = [];
  if (pwDir && fs.existsSync(pwDir)) {
    for (const f of fs.readdirSync(pwDir).filter((x) => x.endsWith('.json'))) {
      try { tests = tests.concat(flattenPw(JSON.parse(fs.readFileSync(path.join(pwDir, f), 'utf8')))); } catch (e) {
        steps.push({ name: 'parse-' + f, cmd: '', exit: null, status: 'inconclusive' });
      }
    }
  }
  // A step that "passed" but whose Playwright report is missing cannot be trusted.
  for (const s of steps) if (s.name.startsWith('pw-') && s.status === 'passed' && !tests.length) s.status = 'inconclusive';
  const result = {
    schema: 1, suite, target, url, finishedAt: new Date().toISOString(),
    status: overall(steps, tests), steps, tests,
    summary: { steps: summarize(steps), tests: summarize(tests) },
  };
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');
  return result;
}

if (require.main === module) {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'suite') buildSuite(...a);
  else { console.error('usage: aidev-results.js suite <steps.tsv> <out.json> <suite> <target> <url> <pwdir>'); process.exit(2); }
}
module.exports = { buildSuite, flattenPw, summarize, overall, STATUSES };
