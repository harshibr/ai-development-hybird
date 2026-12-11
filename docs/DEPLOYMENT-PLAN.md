# Deployment integration plan (PROPOSAL ONLY: nothing here is implemented or executed)

Goal workflow: local dev + test -> human staging approval -> commit + push to staging -> GitHub Actions mandatory tests -> failure blocks deploy -> success lets Coolify deploy staging -> verify the exact deployed commit -> staging API + browser tests -> staging report -> SEPARATE production approval -> deploy production -> read-only smoke tests -> rollback.

## What exists today (read from templates/pipeline.yml, scripts/release.sh; deployment scripts are human-run only, agents are blocked by the hook)
- `release.sh staging|production|both|rollback`, `--skip-gate` and `--no-ci-check` exist as plain CLI flags; `both` bundles the staging and production decisions into one command.
- `pipeline.yml`: `test` job, then `deploy-staging` (needs `test`, only if repo variable `STAGING_URL` is set) and `deploy-live` (needs `test`, only if `LIVE_URL` is set, `environment: production`). The jobs WAIT for the host to deploy (`wait-deploy.sh`) and then test; they do not trigger the deploy.
- Coolify appears only in a comment. Nothing stops Coolify's own "auto deploy on push" from deploying a commit whose tests have not run or have failed.

## Gaps against the required workflow
1. **Coolify can bypass the tests.** `needs: test` only gates the waiting job, not the host. This is the main risk.
2. Staging/production jobs are silently skipped when `STAGING_URL`/`LIVE_URL` are unset, and a skipped deploy is counted as success by the wait logic.
3. `wait-deploy.sh` accepts a deployment that is "ahead", only warns when it cannot prove the commit, and `EXPECT_COMMIT` is not enforced; health path is hard-coded.
4. No machine-checkable human approval for a release (only prompts); `--skip-gate`, `--no-ci-check` and `both` can weaken or merge approvals.
5. No branch protection or required reviewers configured on `production`; no staging verification report artifact; no automatic rollback after a failed live smoke test; `backup.sh` is local-only with no restore, not wired into release.
6. `curl` is not in the agent hook's forbidden list, so an agent could call a Coolify API; deployment credentials must never be reachable by agents.

## Proposed design
1. **Make GitHub Actions the only deployer.** In Coolify turn OFF auto-deploy for the staging and production applications. The pipeline, after `test` passes, calls Coolify's deploy API/webhook (token stored as an environment secret of the `staging` / `production` GitHub environments, never in the repo, never in `.env` of this workshop).
2. **Gate order in `pipeline.yml`** (new jobs, `needs:` chain): `test` -> `deploy-staging` (trigger Coolify) -> `verify-staging-commit` -> `staging-api-browser-tests` -> `staging-report` (uploaded artifact + job summary) -> `deploy-production` (environment `production` with REQUIRED REVIEWERS = the separate human approval) -> `verify-production-commit` -> `production-smoke` (read-only `@smoke` only) -> on failure `rollback-production`.
3. **Fail closed when unconfigured:** a missing `STAGING_URL` / `LIVE_URL` / Coolify secret fails the run with a clear message instead of skipping; the wait step counts `skipped` as failure.
4. **Exact-commit verification:** the app exposes its commit SHA (build-time env, e.g. `/api/health` or `/version`); `wait-deploy.sh` requires equality with `github.sha` (not "ahead"), with a timeout, and `HEALTH_PATH` read from the project config instead of hard-coded.
5. **Approvals:** staging release approval = `aidev approve release-staging` (typed in the human's terminal, hash-bound to the exact diff/commit); production approval = the GitHub `production` environment reviewer click, independent of the staging one. Remove `both`, and make `--skip-gate` / `--no-ci-check` refuse unless a human-approved waiver exists (same mechanism as `waive`).
6. **GitHub settings (human, one-time):** branch protection on `staging` and `main` (require the `test` check, no force-push, no direct push to `main`); required reviewers on the `production` environment; deploy secrets scoped to environments.
7. **Rollback and backup:** before production deploy, run a DB dump (`DB_DUMP_CMD` from onboarding) as a pipeline step stored as an artifact; rollback job redeploys the previous good SHA (tag `staging-ok` created when staging verification passes, not only at promotion); document that DB restore is a manual, human-approved step.
8. **Agents stay out:** add `curl`/`wget` to the hook's forbidden commands for agent roles, keep `release.sh`, `connect-hosting.sh`, `branch-setup.sh` human-only; deployment tokens never present in the agent environment.

## Verification of the design (before any real use)
- Run against a throwaway GitHub repo and a Coolify test application only (no production credentials): (a) push with a failing test and confirm Coolify does NOT deploy; (b) push with passing tests and confirm deploy of the exact SHA; (c) confirm a manual Coolify "deploy" button / push webhook cannot deploy staging while auto-deploy is off; (d) force a smoke failure and confirm rollback; (e) confirm the production job waits for a reviewer.
- Add unit tests for the new `wait-deploy.sh` rules and for the release-approval binding.

## Needs your decision before implementation
1. Is Coolify reachable only from your self-hosted runner, or from GitHub-hosted runners (decides how the pipeline calls it)?
2. Are you willing to disable Coolify auto-deploy and use API-triggered deploys? (This is the only reliable way to guarantee the tests cannot be bypassed.)
3. Which person/team is the production reviewer?
4. Approve implementing the changes above in this repo (templates and scripts) as a first step, with no contact to real GitHub, Coolify or hosting.
