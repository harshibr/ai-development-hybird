# Hybrid release integration plan, staging MVP (APPROVED; implemented and locally validated with simulations only, see docs/HYBRID.md)

Decisions (from the owner): keep the existing architecture. Coolify keeps auto-deploying the staging branch on push; GitHub Actions tests and the Coolify deploy may run independently. No API-triggered deploys, no CI-before-deploy redesign, no production/rollback changes (kept, not executed).

Workflow: onboard -> `/aidev:develop` (all local gates) -> human final approval -> `complete` (verified `final.patch`) -> **`/aidev:release staging`** (new) -> human staging-release approval (typed in terminal) -> existing `release.sh staging` commits and pushes -> existing pipeline tests -> Coolify auto-deploys -> existing post-deploy wait and staging tests -> **release report** (new).

## 1. What can be reused WITHOUT modification
| Existing piece | Use |
|---|---|
| `scripts/release.sh staging` | The only thing that commits and pushes. Already runs integrity + security + related tests (the declared scope) before committing, pulls GitHub's staging, refuses to push on conflict, logs to `logs/releases.log`. Never called with `--skip-gate`. |
| `scripts/branch-setup.sh` | Puts `workspace/code` on the staging branch (ff-only, syncs main). Called by `release.sh`. |
| `scripts/seed-pipeline.sh` + `templates/pipeline.yml`, `templates/ci/*` | Generates the project's workflow (`test` job on the configured runner incl. self-hosted `CI_RUNNER`, `deploy-staging` job: waits for the host, runs full API+browser tests on staging, uploads report and a summary). Unchanged. |
| `scripts/connect-hosting.sh` | Sets `STAGING_URL`/`STAGING_API_URL` repo variables (human-run, one time). Unchanged. |
| `wait-deploy.sh` | Waits until the API's `/api/health` reports the pushed commit (or a later one) and the host reports success. Reused as is. |
| `release.sh production / rollback`, `backup.sh`, `blue-green.sh` | Preserved, never invoked by the hybrid layer. |
| `wait_ci` in `release.sh` | Reads the latest GitHub run per workflow for an exact commit; reused by calling `release.sh`'s logic through `gh` in the report step (same query). |

## 2. What is missing (the hybrid-to-release bridge)
1. **Nothing ties `release.sh` to a verified task.** It commits `git add -A` of whatever is in `workspace/code`, including unrelated edits and the seeded test harness. Verified work currently lives only in `final.patch` (the worktree is removed).
2. **No application of the patch to the staging checkout** with a check that it matches the approved fingerprint and touches nothing else.
3. **No release-specific human approval** hash-bound to (task, patch hash, base commit, target branch).
4. **No honest report.** `release.sh staging` ends at "GitHub now tests it". Nothing reports the CI result, the Coolify deployment, or whether the deployed commit equals the pushed one. `wait-deploy.sh` accepts "ahead" and only *warns* when the API reports no commit, and `deploy-staging` is skipped silently when `STAGING_URL` is unset; both must be reported as **unverified**, never as success.

## 3. Design (minimal)
New CLI commands in `scripts/aidev.js` plus one skill. All shell logic stays in the existing scripts.

- `aidev release-prep` (agent- and human-runnable, no credentials, no network):
  - refuses unless the task is `completed`, the gate passed, final approval is valid and bound to the current report, and `final.patch` hash equals `recover.json` (and the recorded fingerprint);
  - checks `workspace/code` is on the staging branch with no changes except the known harness (list recorded at load time); `git apply --check` of the patch (no 3-way, no overwrite); on success applies it and verifies the resulting tree equals the approved tree for the patch's files; writes `release-request.json` (task, patch sha256, files, base sha, staging tip, commit message `AI: <task title> [aidev <task id>]`);
  - on any failure leaves `workspace/code` untouched (it applies to a temporary worktree first, then transfers the patch only after the check passes).
- `aidev approve release-staging`: the existing typed-phrase mechanism, hash = request file. Any change to the patch or to the staging tip invalidates it (re-run prep).
- `aidev release staging` (**human terminal only**, TTY required, never available to agents; the hook already denies `release.sh`, `gh`, `git push`): re-validates everything above, confirms `git status` contains exactly the patch files plus the harness, then runs the existing `scripts/release.sh staging -m "<message>"` (no `--skip-gate`). Credentials stay in the human's own `gh`/git session; agents never see them.
- `aidev release-report` (read-only, uses `gh` in the human's terminal or CI token): for the pushed SHA reports (a) GitHub Actions per workflow/job (test, deploy-staging) with result, (b) deployment status as seen by GitHub, (c) `STAGING_API_URL/api/health` commit vs the pushed SHA: `verified` only on equality, `ahead` shown as such, `no commit reported` or no `STAGING_URL` = **unverified**, (d) staging test result from the `deploy-staging` job. Overall status is `success` only if CI passed, the deploy-staging job ran (not skipped) and passed, and the commit is verified; anything else is `failed` / `incomplete` with the reason. Writes `release-report.md` into the task folder.
- Skill `/aidev:release staging` (user-invocable only, `disable-model-invocation`): runs `aidev release-prep`, shows request and diff, tells the human to run the two terminal commands, and after the push runs `aidev release-report` and presents it. It never runs `release.sh`.
- Coolify auto-deploy stays as is. **Accepted limitation, always printed in the report:** staging may be deployed before or even if GitHub tests fail; the report states which happened and flags "deployed with failing/pending CI" in red. No automatic rollback; the human decides (`release.sh rollback staging`, shown as a suggestion, not run).

## 4. How the required guarantees are met
| Requirement | Mechanism |
|---|---|
| Only verified, approved tasks release | `release-prep` and `release staging` both re-check task `completed`, gate PASS, valid final approval. |
| Saved patch = approved implementation | Patch sha256 and tree fingerprint recorded at `complete`; re-verified at prep and at release. |
| No overwrite of unrelated changes | Clean-tree check (except harness), `git apply --check` without 3-way, final `git status` must equal the patch file list. |
| Local verification failures block release | `release.sh` still runs integrity, security, related tests; hybrid gate already blocks `complete`. |
| Human approval before commit/push | Separate `release-staging` approval typed in a terminal; release command requires TTY. |
| Existing GitHub Actions and Coolify unchanged | No change to templates, pipeline, hosting settings. |
| Staging checks the expected commit | `release-report` compares health-reported commit to the pushed SHA. |
| Failures clearly reported; never a false success | Tri-state per check (passed / failed / unverified), overall success only when all are passed. |

## 5. Files to modify / add
- `scripts/aidev.js`: add `release-prep`, `release` (wrapper), `release-report`, `release-staging` approval kind (about 250 lines).
- `scripts/aidev-hook.js`: deny `aidev release` for agents (like `approve`); allow `release-prep` and `release-report` for the orchestrator.
- `plugin/aidev/skills/release/SKILL.md`: new, about 40 lines.
- `.claude/settings.json`: allow `node scripts/aidev.js release-prep`/`release-report`; keep `release.sh` on ask/deny for agents.
- `test/aidev-release.test.js`: new (against a local bare git "origin" and a stubbed `gh`; no network).
- `docs/HYBRID.md`: short section. No change to `release.sh`, `branch-setup.sh`, `seed-pipeline.sh`, `connect-hosting.sh`, templates, backup or rollback.

## 6. Estimate
About 1 working day: 3 to 4 hours for the three commands and hook/skill changes, 2 to 3 hours for tests with a local bare origin and stub `gh`, 1 to 2 hours for an end-to-end dry run. A real staging run depends on item (1) below.

## 7. Questions that need your approval
1. **First real run:** I propose validating everything locally with a bare-git origin and a stubbed `gh` (no GitHub, no Coolify). A true end-to-end staging test needs a real throwaway GitHub repository with the pipeline, your self-hosted runner and a Coolify staging app. Do you want me to prepare that run later, with you executing the push yourself?
2. **Harness and pipeline files:** the first release of a newly loaded project would also commit the seeded `tests/` harness and `.github/` workflow (as `release.sh` already does today). Confirm that is acceptable for the first staging push, or say you prefer them committed separately.
3. **Report location of the Coolify health commit:** does your staging API's `/api/health` return a `commit` field? If not, the report will always say "unverified" for the deployed commit until the app (not the platform) is changed to expose it.
