// Task-owned database access for the test helpers (PostgreSQL via psql, MongoDB via mongosh; no npm packages, no network).
//
// THE RULE: nothing here touches a database until assertTaskOwnedDb() has PROVED it is the disposable database that belongs to this
// task runtime. The proof is not a hostname or a secret scan. It is:
//   1. the platform's own environment names the runtime and the task (AIDEV_RUNTIME, AIDEV_TASK_ID),
//   2. the data folder (AIDEV_DB_DIR) sits under .aidev/tasks/<that task>/run[-baseline]/db and matches the runtime,
//   3. the connection is built ONLY from AIDEV_DB_PORT on 127.0.0.1 (no URL, host or PG*/MONGO* variable from the environment is used),
//      (checked on the REAL path too: a symlink named like a task folder that points at another database is refused)
//   4. the SERVER ITSELF reports that same data folder (postgres: SHOW data_directory; mongo: getCmdLineOpts dbPath).
// Anything else throws before a single statement runs. This file is protected (agents cannot edit it) and is part of the approved hash.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './data.js';

export const stats = { statements: 0 };
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
export const ident = (v, what) => { if (!IDENT.test(String(v))) throw new Error(`helpers: ${what} "${v}" is not a plain identifier`); return String(v); };

const TOOL_DIRS = () => {
  const out = []; for (const root of ['/usr/lib/postgresql', '/usr/pgsql', '/opt/homebrew/opt', '/usr/local/opt']) { try { for (const v of fs.readdirSync(root)) out.push(path.join(root, v, 'bin')); } catch (e) { /* none */ } }
  return [process.env.AIDEV_PG_BIN, process.env.AIDEV_MONGO_BIN, ...out, '/usr/bin', '/usr/local/bin'].filter(Boolean);
};
function tool(name) {
  for (const d of [...String(process.env.PATH || '').split(':'), ...TOOL_DIRS()]) { const f = path.join(d, name); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch (e) { /* next */ } }
  throw new Error(`helpers: "${name}" was not found on PATH or in the usual install folders (set AIDEV_PG_BIN / AIDEV_MONGO_BIN)`);
}
const cleanEnv = () => ({ PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || '/tmp', LANG: 'C' }); // no PG*/MONGO*/DATABASE_URL leaks into the child

function run(cmd, args) {
  stats.statements += 1;
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: cleanEnv(), timeout: 20000 });
  if (r.error) throw new Error(`helpers: could not run ${path.basename(cmd)}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`helpers: ${path.basename(cmd)} failed: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  return (r.stdout || '').trim();
}
const real = (p) => { try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); } };

// the engine adapters, deliberately tiny. `port` always comes from a verified environment.
const adapters = {
  postgres: {
    sql: (port, db, q) => run(tool('psql'), ['-h', '127.0.0.1', '-p', String(port), '-d', db, '-X', '-v', 'ON_ERROR_STOP=1', '-tAc', q]),
    serverDir: (port, db) => adapters.postgres.sql(port, db, 'SHOW data_directory'),
  },
  mongo: {
    js: (port, db, code) => run(tool('mongosh'), ['--quiet', '--host', '127.0.0.1', '--port', String(port), db, '--eval', code]),
    serverDir: (port, db) => adapters.mongo.js(port, db, 'print(db.adminCommand({ getCmdLineOpts: 1 }).parsed.storage.dbPath)'),
  },
};

// Returns { engine, port, db, dir } when (and only when) the database is this task runtime's own. Throws otherwise. `env` is injectable for tests.
export function assertTaskOwnedDb(env = process.env) {
  const engine = DATA.engine;
  if (!adapters[engine]) throw new Error(`helpers: DATA.engine is "${engine}": only postgres and mongo are supported (and it must be configured in helpers/data.js)`);
  const db = ident(DATA.database, 'DATA.database');
  const rt = env.AIDEV_RUNTIME; const id = env.AIDEV_TASK_ID;
  if (rt !== 'task' && rt !== 'baseline') throw new Error('helpers: refusing to touch a database outside an aidev task runtime (AIDEV_RUNTIME is not "task" or "baseline")');
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('helpers: refusing: AIDEV_TASK_ID is missing');
  const port = Number(env.AIDEV_DB_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('helpers: refusing: AIDEV_DB_PORT is not a valid port');
  const dirEnv = env.AIDEV_DB_DIR || '';
  const want = new RegExp(`/\\.aidev/tasks/${id.replace(/[.]/g, '\\.')}/${rt === 'task' ? 'run' : 'run-baseline'}/db$`);
  if (!dirEnv || !want.test(path.resolve(dirEnv)) || !want.test(real(dirEnv))) throw new Error(`helpers: refusing: AIDEV_DB_DIR is not this task's ${rt} database folder (expected .../.aidev/tasks/${id}/${rt === 'task' ? 'run' : 'run-baseline'}/db)`);
  const reported = adapters[engine].serverDir(port, db);   // the live proof: ask the server on that port where its data lives
  if (real(reported) !== real(dirEnv)) throw new Error(`helpers: refusing: the database listening on port ${port} reports data folder "${reported}", not this task's "${dirEnv}". It is not the task's own database.`);
  return { engine, port, db, dir: real(dirEnv) };
}

// ---- operations (every one proves ownership first)
const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;
const SYNTHETIC = [/^aidev-%$/, /^%@example\.test$/, /^%@test\.test$/];
export function markersOk(markers = DATA.markers) { return Array.isArray(markers) && markers.length > 0 && markers.every((m) => SYNTHETIC.some((re) => re.test(m))); }
const toRegex = (m) => '^' + m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*') + '$';
const matches = (value, markers) => markers.some((m) => new RegExp(toRegex(m)).test(String(value)));

export function count(env = process.env) {
  const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'DATA.collection'); const key = ident(DATA.keyField, 'DATA.keyField');
  if (!markersOk()) throw new Error('helpers: DATA.markers must be only: aidev-%, %@example.test, %@test.test');
  if (o.engine === 'postgres') return Number(adapters.postgres.sql(o.port, o.db, `SELECT count(*) FROM ${col} WHERE ${DATA.markers.map((m) => `${key} LIKE ${lit(m)}`).join(' OR ')}`));
  return Number(adapters.mongo.js(o.port, o.db, `print(db.getCollection(${JSON.stringify(col)}).countDocuments({ $or: ${JSON.stringify(DATA.markers.map((m) => ({ [key]: { $regex: toRegex(m) } })))} }))`));
}
export function seedAll(env = process.env) {
  const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'DATA.collection'); const key = ident(DATA.keyField, 'DATA.keyField');
  if (!markersOk()) throw new Error('helpers: DATA.markers must be only: aidev-%, %@example.test, %@test.test');
  for (const row of DATA.seed) { // every seeded row must itself be synthetic, so cleanup can remove it and nothing real is ever created
    if (!matches(row[key], DATA.markers)) throw new Error(`helpers: seed row ${JSON.stringify(row[key])} does not match a synthetic marker`);
    for (const k of Object.keys(row)) ident(k, 'a seed field name');
  }
  for (const row of DATA.seed) {
    const keys = Object.keys(row);
    if (o.engine === 'postgres') adapters.postgres.sql(o.port, o.db, `INSERT INTO ${col} (${keys.join(', ')}) VALUES (${keys.map((k) => lit(row[k])).join(', ')}) ON CONFLICT DO NOTHING`);
    else adapters.mongo.js(o.port, o.db, `db.getCollection(${JSON.stringify(col)}).updateOne({ ${key}: ${JSON.stringify(row[key])} }, { $setOnInsert: ${JSON.stringify(row)} }, { upsert: true })`);
  }
  return DATA.seed.length;
}
// Deletes ONLY rows that carry a synthetic marker. Idempotent: a second call removes nothing and does not fail.
export function cleanup(env = process.env) {
  const before = count(env);                       // proves ownership first
  const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'DATA.collection'); const key = ident(DATA.keyField, 'DATA.keyField');
  if (before === 0) return { removed: 0 };
  if (o.engine === 'postgres') adapters.postgres.sql(o.port, o.db, `DELETE FROM ${col} WHERE ${DATA.markers.map((m) => `${key} LIKE ${lit(m)}`).join(' OR ')}`);
  else adapters.mongo.js(o.port, o.db, `db.getCollection(${JSON.stringify(col)}).deleteMany({ $or: ${JSON.stringify(DATA.markers.map((m) => ({ [key]: { $regex: toRegex(m) } })))} })`);
  return { removed: before - count(env) };
}
// used only by selftest.js to prove cleanup leaves non-synthetic rows alone
export function _insertRaw(row, env = process.env) { const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'c'); const keys = Object.keys(row).map((k) => ident(k, 'f'));
  if (o.engine === 'postgres') adapters.postgres.sql(o.port, o.db, `INSERT INTO ${col} (${keys.join(', ')}) VALUES (${keys.map((k) => lit(row[k])).join(', ')})`);
  else adapters.mongo.js(o.port, o.db, `db.getCollection(${JSON.stringify(col)}).insertOne(${JSON.stringify(row)})`); }
export function _deleteExact(value, env = process.env) { const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'c'); const key = ident(DATA.keyField, 'k');
  if (o.engine === 'postgres') adapters.postgres.sql(o.port, o.db, `DELETE FROM ${col} WHERE ${key} = ${lit(value)}`);
  else adapters.mongo.js(o.port, o.db, `db.getCollection(${JSON.stringify(col)}).deleteMany({ ${key}: ${JSON.stringify(value)} })`); }
export function _existsExact(value, env = process.env) { const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'c'); const key = ident(DATA.keyField, 'k');
  return o.engine === 'postgres' ? Number(adapters.postgres.sql(o.port, o.db, `SELECT count(*) FROM ${col} WHERE ${key} = ${lit(value)}`)) > 0
    : Number(adapters.mongo.js(o.port, o.db, `print(db.getCollection(${JSON.stringify(col)}).countDocuments({ ${key}: ${JSON.stringify(value)} }))`)) > 0; }
export function _tableExists(env = process.env) { const o = assertTaskOwnedDb(env); const col = ident(DATA.collection, 'c');
  return o.engine === 'postgres' ? adapters.postgres.sql(o.port, o.db, `SELECT to_regclass('public.${col}') IS NOT NULL`) === 't' : adapters.mongo.js(o.port, o.db, `print(db.getCollectionNames().includes(${JSON.stringify(col)}))`).trim() === 'true'; }
