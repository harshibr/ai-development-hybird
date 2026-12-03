// Unit tests (no network) for the guard that stops a READ-ONLY target (live) from ever registering a user.
import { test, expect } from '@playwright/test';
import { assertMayRegister } from '../helpers/live-guard.js';

const withCreds = { email: 'ci-smoke@example.test', password: 'a-long-test-password' };

test('read-only target WITH credentials: allowed, the test logs in instead of registering', () => {
  expect(() => assertMayRegister({ readOnly: true, creds: withCreds })).not.toThrow();
});

test('read-only target WITHOUT credentials: refuses to register and names the missing secrets', () => {
  expect(() => assertMayRegister({ readOnly: true, creds: {} })).toThrow(/refusing to register/i);
  expect(() => assertMayRegister({ readOnly: true, creds: {} })).toThrow(/TEST_USER_EMAIL/);
  expect(() => assertMayRegister({ readOnly: true, creds: {} })).toThrow(/TEST_USER_PASSWORD/);
});

test('read-only target with only ONE of the two credentials: still refuses', () => {
  expect(() => assertMayRegister({ readOnly: true, creds: { email: withCreds.email } })).toThrow(/refusing to register/i);
  expect(() => assertMayRegister({ readOnly: true, creds: { password: withCreds.password } })).toThrow(/refusing to register/i);
});

test('normal target (local, CI machine, staging) without credentials: registering a fresh user is allowed', () => {
  expect(() => assertMayRegister({ readOnly: false, creds: {} })).not.toThrow();
  expect(() => assertMayRegister({ readOnly: false, creds: withCreds })).not.toThrow();
});
