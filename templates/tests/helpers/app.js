// THE ONE PROJECT-SPECIFIC FILE of the test helpers.
// scripts/load-project.sh copies it with common defaults (JSON login at /api/auth/..., a page with Email / Password fields and a
// Log out button). The FIRST time you work on a project, adapt it to the real app: read the project's login and register routes and
// pages, fix every value that is wrong, and prove it with the API test (tests/api/accounts.spec.js) and a browser login.
// Everything else in helpers/ (accounts.js, live-guard.js, fixtures.js) works for any project and should not need changes.
export const APP = {
  // How a user is created and logged in through the API (used by apiSession in API tests).
  api: {
    registerPath: '/api/auth/register',
    loginPath: '/api/auth/login',
    body: ({ email, password }) => ({ email, password }), // the JSON the routes expect
    token: (json) => json.token,                           // where the session token is in the answer
    mePath: null,                                          // optional: a route only a logged-in user can read (e.g. '/api/me'); helpers-check calls it
  },
  // How the browser gets a logged-in user (used by signIn in browser tests).
  ui: {
    // Create an account through the real pages (only used on throwaway targets: the local app and the CI machine).
    register: async (page, { email, password }) => {
      await page.goto('/');
      await page.getByRole('button', { name: /sign ?up|register|create account/i }).first().click();
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(password);
      await page.getByRole('button', { name: /sign ?up|register|create/i }).last().click();
    },
    // Open the login page, then fill the login form that is shown (used on real sites with pre-made accounts).
    openLogin: async (page) => { await page.goto('/'); },
    fillLogin: async (page, { email, password }) => {
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(password);
      await page.getByRole('button', { name: /log ?in|sign ?in/i }).click();
    },
    // Something only a logged-in user sees (waited for after logging in).
    loggedIn: (page) => page.getByRole('button', { name: /log ?out|sign ?out/i }),
    // What the page shows when a login is refused.
    rejected: (page) => page.getByRole('alert'),
  },
};
