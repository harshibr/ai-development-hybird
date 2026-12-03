// Test accounts, by role. Generic: the project-specific parts (login routes, page selectors) live in helpers/app.js.
//  - REAL sites (staging, live): tests use PRE-MADE accounts from environment variables and NEVER register a user.
//      user  -> TEST_USER_EMAIL / TEST_USER_PASSWORD
//      user2 -> TEST_USER2_EMAIL / TEST_USER2_PASSWORD   (for tests that need a second person)
//  - THROWAWAY targets (the local app, the CI test job): tests register fresh unique users, so tests running
//    in parallel never share an account.
// A target counts as throwaway only when BASE_URL is a local address and neither NO_REGISTER=1 nor READ_ONLY_TARGET=1 is set.
// A test that MUST create a user (a registration test) is tagged @new-user in its title: staging runs with --grep-invert @new-user.
import { APP } from './app.js';
import { isReadOnlyTarget } from './live-guard.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const FRESH_PASSWORD = process.env.TEST_PASSWORD || 'Test' + 'Pass1!';
const VARS = { user: ['TEST_USER_EMAIL', 'TEST_USER_PASSWORD'], user2: ['TEST_USER2_EMAIL', 'TEST_USER2_PASSWORD'] };

const newUid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function isDisposableTarget() {
  if (process.env.NO_REGISTER === '1' || isReadOnlyTarget()) return false;
  try {
    return LOCAL_HOSTS.has(new URL(process.env.BASE_URL || 'http://127.0.0.1:3000').hostname);
  } catch {
    return false;
  }
}

function varsFor(role) {
  const names = VARS[role];
  if (!names) throw new Error(`unknown test account role "${role}" (known roles: ${Object.keys(VARS).join(', ')})`);
  return names;
}

export function getAccount(role = 'user') {
  const [emailVar, passwordVar] = varsFor(role);
  const email = process.env[emailVar];
  const password = process.env[passwordVar];
  return email && password ? { email, password } : null;
}

export function requireAccount(role = 'user') {
  const account = getAccount(role);
  if (account) return account;
  const [emailVar, passwordVar] = varsFor(role);
  throw new Error(
    `No "${role}" test account for this real site, so refusing to register one. ` +
      `Create the account once on the site and set ${emailVar} and ${passwordVar} (GitHub environment secrets, or .env locally).`
  );
}

// API tests: returns { token, email, password } for a role.
export async function apiSession(request, role = 'user', { uid = newUid() } = {}) {
  if (isDisposableTarget()) {
    const email = `${role}-${uid}@test.test`;
    const res = await request.post(APP.api.registerPath, { data: APP.api.body({ email, password: FRESH_PASSWORD }) });
    if (!res.ok()) throw new Error(`registering a fresh "${role}" user failed with HTTP ${res.status()}`);
    return { token: APP.api.token(await res.json()), email, password: FRESH_PASSWORD };
  }
  const { email, password } = requireAccount(role);
  const res = await request.post(APP.api.loginPath, { data: APP.api.body({ email, password }) });
  if (!res.ok()) {
    throw new Error(`login for the "${role}" test account failed with HTTP ${res.status()}: check that the account exists and its secrets are right`);
  }
  return { token: APP.api.token(await res.json()), email, password };
}

// Browser: fill the login form that is currently shown.
export async function loginWith(page, { email, password }) {
  await APP.ui.fillLogin(page, { email, password });
}

// Browser tests: ends logged in. Returns { email, password } to log in again later with loginWith.
export async function signIn(page, role = 'user', { uid = newUid() } = {}) {
  if (isDisposableTarget()) {
    const email = `${role}-${uid}@test.test`;
    await APP.ui.register(page, { email, password: FRESH_PASSWORD });
    await APP.ui.loggedIn(page).waitFor();
    return { email, password: FRESH_PASSWORD };
  }
  const account = requireAccount(role);
  await APP.ui.openLogin(page);
  await loginWith(page, account);
  await Promise.race([
    APP.ui.loggedIn(page).waitFor(),
    APP.ui.rejected(page).waitFor().then(() => {
      throw new Error(`login for the "${role}" test account was rejected: check that the account exists and its secrets are right`);
    }),
  ]);
  return account;
}
