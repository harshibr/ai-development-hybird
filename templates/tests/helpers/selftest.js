// Validation of the generated helpers, run by `node scripts/aidev.js helpers-check` and by the preflight, against the TASK's OWN stack.
// Prints one JSON line {"ok":bool,"checks":[...]} and, for each failure, a "HELPERS_FAIL <name>: <detail>" line the failure classifier understands.
// Needs no browser. Nothing is ever executed against a database that has not proved it belongs to this task runtime.
import { DATA } from './data.js';
import { APP } from './app.js';
import { assertTaskOwnedDb, count, seedAll, cleanup, markersOk, stats, _insertRaw, _deleteExact, _existsExact, _tableExists } from './db.js';
import { apiLogin, authed, apiBase } from './api.js';

const checks = [];
const add = (name, ok, detail = '') => checks.push({ name, ok: ok === 'skipped' ? 'skipped' : !!ok, detail: String(detail).slice(0, 300) });
const attempt = async (name, fn) => { try { const d = await fn(); add(name, d === 'skipped' ? 'skipped' : true, d === 'skipped' ? 'not applicable here' : typeof d === 'string' ? d : ''); } catch (e) { add(name, false, e.message); } };
const mustThrow = (fn) => { try { fn(); return false; } catch (e) { return e.message; } };

if (!DATA.engine) {
  console.log(JSON.stringify({ ok: true, configured: false, checks: [{ name: 'configured', ok: 'skipped', detail: 'helpers/data.js has no engine: no database helpers to validate' }] }));
  process.exit(0);
}
const env = process.env;
await attempt('markers_synthetic', () => { if (!markersOk()) throw new Error('DATA.markers must be only aidev-%, %@example.test or %@test.test'); return `${DATA.markers.join(', ')}`; });
await attempt('db_owned', () => { const o = assertTaskOwnedDb(env); return `${o.engine} on 127.0.0.1:${o.port} reports ${o.dir}`; });
// the proof must REFUSE anything that is not this task's database
await attempt('db_foreign_rejected', () => {
  const msgs = [
    mustThrow(() => assertTaskOwnedDb({ ...env, AIDEV_DB_DIR: '/var/lib/postgresql/16/main' })),
    mustThrow(() => assertTaskOwnedDb({ ...env, AIDEV_RUNTIME: undefined })),
    mustThrow(() => assertTaskOwnedDb({ ...env, AIDEV_TASK_ID: 'some-other-task' })),
    mustThrow(() => assertTaskOwnedDb({ ...env, AIDEV_DB_PORT: String(Number(env.AIDEV_DB_PORT) + 1) })),
    mustThrow(() => assertTaskOwnedDb({ ...env, AIDEV_RUNTIME: env.AIDEV_RUNTIME === 'task' ? 'baseline' : 'task' })),
  ];
  if (msgs.some((m) => m === false)) throw new Error('a foreign or tampered database setting was accepted');
  return 'wrong folder, runtime, task, port and runtime/folder mismatch were all refused';
});
await attempt('schema_present', () => { if (!_tableExists(env)) throw new Error(`table "${DATA.collection}" does not exist in the task database: the app must create it (migration) before the helpers run`); return DATA.collection; });
await attempt('seed', () => { cleanup(env); const n = seedAll(env); const c = count(env); if (c < n) throw new Error(`seeded ${n} rows but ${c} are visible`); return `${n} synthetic row(s)`; });
await attempt('cleanup_removes_only_synthetic', () => {
  const real = `keep-me-${Date.now().toString(36)}@customer.invalid`; // a row that must NEVER be removed by cleanup
  _insertRaw({ [DATA.keyField]: real }, env);
  try { const r = cleanup(env); if (count(env) !== 0) throw new Error('synthetic rows are still there after cleanup'); if (!_existsExact(real, env)) throw new Error('cleanup removed a NON-synthetic row'); return `removed ${r.removed}, left the non-synthetic row alone`; }
  finally { _deleteExact(real, env); }
});
await attempt('cleanup_idempotent', () => { const a = cleanup(env); const b = cleanup(env); if (b.removed !== 0) throw new Error('a second cleanup removed rows'); return `second run removed ${b.removed}`; });
await attempt('cleanup_refuses_unowned', () => {
  const before = stats.statements;
  const m = mustThrow(() => cleanup({ ...env, AIDEV_DB_DIR: '/tmp/not-this-tasks-db' })); if (m === false) throw new Error('cleanup ran against an unverified database');
  const m2 = mustThrow(() => seedAll({ ...env, AIDEV_RUNTIME: '' })); if (m2 === false) throw new Error('seed ran against an unverified database');
  return `refused before running any statement (${stats.statements - before} database calls were made by the refusals)`;
});
await attempt('api_local_only', () => { if (!env.API_URL && !env.BASE_URL) return 'skipped'; apiBase(env); const bad = mustThrow(() => apiBase({ API_URL: 'https://example.com' })); if (bad === false) throw new Error('a non-local API was accepted'); return 'only a local API is accepted'; });
await attempt('auth_and_api', async () => {
  if (!env.API_URL) return 'skipped';
  const s = await apiLogin('user', env); if (APP.api.mePath) { const r = await authed(s).get(APP.api.mePath); if (!r.ok) throw new Error(`authenticated GET ${APP.api.mePath} answered HTTP ${r.status}`); }
  cleanup(env); return `registered and logged in ${s.email}${APP.api.mePath ? ', authenticated read ok' : ''}`;
});
await attempt('final_cleanup', () => { cleanup(env); if (count(env) !== 0) throw new Error('synthetic rows remain'); return 'no synthetic rows left'; });

const bad = checks.filter((c) => c.ok === false);
for (const c of bad) console.log(`HELPERS_FAIL ${c.name}: ${c.detail}`);
console.log(JSON.stringify({ ok: bad.length === 0, configured: true, checks }));
process.exit(bad.length ? 1 : 0);
