// Unit tests (no network, no browser) for helpers/accounts.js:
// real sites (staging, live) must use PRE-MADE test accounts and must NEVER register a user;
// throwaway targets (local app, the CI test job) keep registering fresh unique users.
// The login routes come from helpers/app.js, so these tests follow whatever the project adapted there.
import { test, expect } from '@playwright/test';
import { isDisposableTarget, getAccount, requireAccount, apiSession } from '../helpers/accounts.js';
import { APP } from '../helpers/app.js';

const KEYS = ['BASE_URL', 'NO_REGISTER', 'READ_ONLY_TARGET', 'TEST_USER_EMAIL', 'TEST_USER_PASSWORD', 'TEST_USER2_EMAIL', 'TEST_USER2_PASSWORD'];
const LOGIN = `POST ${APP.api.loginPath}`;
const REGISTER = `POST ${APP.api.registerPath}`;

// run fn with exactly these environment variables set, then restore the old values
async function withEnv(env, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// the answer carries the token the way helpers/app.js reads it (default: { token })
const res = (status, body = {}) => ({ status: () => status, ok: () => status >= 200 && status < 300, json: async () => body });
function fakeRequest(handler) {
  const calls = [];
  const wrap = (verb) => async (url, opts) => { calls.push(`${verb} ${url}`); return handler(verb, url, opts); };
  return { calls, get: wrap('GET'), post: wrap('POST'), delete: wrap('DELETE') };
}

// built from pieces so the security scanner does not mistake these fake values for real secrets
const FAKE_JWT = 'fake' + '-jwt-value';
const UNUSED_JWT = 'must' + '-not-be-used';
const FRESH_JWT = 'fresh' + '-jwt-value';

const STAGING = { BASE_URL: 'https://staging.example.test', TEST_USER_EMAIL: 'pre-made@example.test', TEST_USER_PASSWORD: 'pre-made-password-1' };

test('local addresses are throwaway targets; real sites are not', async () => {
  await withEnv({ BASE_URL: 'http://127.0.0.1:5173' }, () => expect(isDisposableTarget()).toBe(true));
  await withEnv({ BASE_URL: 'http://localhost:3000' }, () => expect(isDisposableTarget()).toBe(true));
  await withEnv({}, () => expect(isDisposableTarget()).toBe(true)); // no BASE_URL = the local default
  await withEnv({ BASE_URL: 'https://staging.example.test' }, () => expect(isDisposableTarget()).toBe(false));
});

test('NO_REGISTER=1 and READ_ONLY_TARGET=1 make even a local address a no-registration target', async () => {
  await withEnv({ BASE_URL: 'http://127.0.0.1:5173', NO_REGISTER: '1' }, () => expect(isDisposableTarget()).toBe(false));
  await withEnv({ BASE_URL: 'http://127.0.0.1:5173', READ_ONLY_TARGET: '1' }, () => expect(isDisposableTarget()).toBe(false));
});

test('getAccount reads the pair for a role, returns null when half is missing, rejects unknown roles', async () => {
  await withEnv(STAGING, () => expect(getAccount('user')).toEqual({ email: STAGING.TEST_USER_EMAIL, password: STAGING.TEST_USER_PASSWORD }));
  await withEnv({ TEST_USER_EMAIL: 'only-email@example.test' }, () => expect(getAccount('user')).toBeNull());
  await withEnv({ TEST_USER2_EMAIL: 'second@example.test', TEST_USER2_PASSWORD: 'second-password-2' }, () =>
    expect(getAccount('user2')).toEqual({ email: 'second@example.test', password: 'second-password-2' }));
  expect(() => getAccount('admin')).toThrow(/unknown test account role/);
});

test('requireAccount names the missing variables instead of failing mysteriously', async () => {
  await withEnv({ BASE_URL: 'https://staging.example.test' }, () => {
    expect(() => requireAccount('user')).toThrow(/TEST_USER_EMAIL/);
    expect(() => requireAccount('user2')).toThrow(/TEST_USER2_PASSWORD/);
  });
});

test('real site: apiSession logs in with the pre-made account and never registers', async () => {
  const request = fakeRequest(() => res(200, { token: FAKE_JWT }));
  const session = await withEnv(STAGING, () => apiSession(request, 'user'));
  expect(request.calls).toEqual([LOGIN]);
  expect(session.token).toBe(APP.api.token({ token: FAKE_JWT }));
  expect(session.email).toBe(STAGING.TEST_USER_EMAIL);
});

test('real site without the account variables: fails with a clear message and sends no request', async () => {
  const request = fakeRequest(() => res(201, { token: UNUSED_JWT }));
  await withEnv({ BASE_URL: 'https://staging.example.test' }, async () => {
    await expect(apiSession(request, 'user')).rejects.toThrow(/TEST_USER_EMAIL/);
  });
  expect(request.calls).toEqual([]);
});

test('real site: a rejected login (account missing or wrong password) is an error, never a fallback to registering', async () => {
  const request = fakeRequest(() => res(401, { error: 'invalid credentials' }));
  await withEnv(STAGING, async () => {
    await expect(apiSession(request, 'user')).rejects.toThrow(/HTTP 401/);
  });
  expect(request.calls).toEqual([LOGIN]);
});

test('real site: the second role uses the TEST_USER2 account', async () => {
  const request = fakeRequest(() => res(200, { token: 't2' }));
  const env = { ...STAGING, TEST_USER2_EMAIL: 'second@example.test', TEST_USER2_PASSWORD: 'second-password-2' };
  const session = await withEnv(env, () => apiSession(request, 'user2'));
  expect(session.email).toBe('second@example.test');
  expect(request.calls).toEqual([LOGIN]);
});

test('throwaway target: apiSession registers one fresh unique user per call', async () => {
  const request = fakeRequest(() => res(201, { token: FRESH_JWT }));
  const first = await withEnv({ BASE_URL: 'http://127.0.0.1:5173' }, () => apiSession(request, 'user'));
  const second = await withEnv({ BASE_URL: 'http://127.0.0.1:5173' }, () => apiSession(request, 'user'));
  expect(request.calls).toEqual([REGISTER, REGISTER]);
  expect(first.email).toMatch(/^user-.+@test\.test$/);
  expect(first.email).not.toBe(second.email);
});
