// Authenticated API requests with synthetic users (plain fetch: no browser, no npm package).
// Uses ONLY the routes configured in helpers/app.js, and only against a local API: it refuses any other host, so a run can never create
// users on a staging or live site. Users are named aidev-<role>-<uid>@example.test, which is exactly what helpers/db.js cleanup removes.
import { APP } from './app.js';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const syntheticEmail = (role = 'user', id = uid()) => `aidev-${role}-${id}@example.test`;

export function apiBase(env = process.env) {
  const raw = env.API_URL || env.BASE_URL;
  if (!raw) throw new Error('helpers/api: neither API_URL nor BASE_URL is set (run inside an aidev task runtime)');
  const u = new URL(raw);
  if (!LOCAL.has(u.hostname)) throw new Error(`helpers/api: refusing ${u.hostname}: synthetic users are only created on a local task runtime`);
  return u.origin;
}
async function call(base, method, path, { token, data } = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: data === undefined ? undefined : JSON.stringify(data) });
  let json = null; try { json = await res.json(); } catch (e) { /* not JSON */ }
  return { status: res.status, ok: res.ok, json };
}
export async function apiLogin(role = 'user', env = process.env) {
  const base = apiBase(env); const email = syntheticEmail(role); const password = env.TEST_PASSWORD || 'Aidev-Synthetic-1!';
  const reg = await call(base, 'POST', APP.api.registerPath, { data: APP.api.body({ email, password }) });
  if (!reg.ok) throw new Error(`helpers/api: registering ${email} failed with HTTP ${reg.status}`);
  const login = await call(base, 'POST', APP.api.loginPath, { data: APP.api.body({ email, password }) });
  if (!login.ok) throw new Error(`helpers/api: logging in ${email} failed with HTTP ${login.status}`);
  const token = APP.api.token(login.json); if (!token) throw new Error('helpers/api: the login answer has no token where APP.api.token() looks');
  return { email, password, token, base };
}
export const authed = (s) => ({ get: (p) => call(s.base, 'GET', p, { token: s.token }), post: (p, data) => call(s.base, 'POST', p, { token: s.token, data }), put: (p, data) => call(s.base, 'PUT', p, { token: s.token, data }), del: (p) => call(s.base, 'DELETE', p, { token: s.token }) });
