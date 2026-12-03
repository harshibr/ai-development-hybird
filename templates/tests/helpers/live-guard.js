// Guard for READ-ONLY targets (the live site).
// A smoke test normally logs in with a pre-made test account (TEST_USER_EMAIL / TEST_USER_PASSWORD).
// When those are missing it may fall back to registering a throwaway user, which is fine on a local or disposable
// environment but would WRITE to the production database. On a read-only target we fail loudly instead.
// The pipeline marks the live job with READ_ONLY_TARGET=1.
export function assertMayRegister({ readOnly, creds }) {
  const hasCreds = Boolean(creds && creds.email && creds.password);
  if (hasCreds || !readOnly) return;
  throw new Error(
    'This is a READ-ONLY target (live) and no test account is configured, so refusing to register a new user. ' +
      'Set the secrets TEST_USER_EMAIL and TEST_USER_PASSWORD for the production environment and pass them to this step.'
  );
}

export const isReadOnlyTarget = () => process.env.READ_ONLY_TARGET === '1';
