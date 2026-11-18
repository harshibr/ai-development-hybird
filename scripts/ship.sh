#!/usr/bin/env bash
# Commit and push the work in workspace/code to GitHub. CI/CD takes it from there.
#   scripts/ship.sh -m "message" [--skip-gate] [--to staging|branch]
# Without --skip-gate the full gate runs first (test integrity, security, unit + API + browser tests).
#   --to staging (default, SHIP_TARGET): push to the project's `staging` branch -> CI tests, deploys staging, promotes to main/live
#   --to branch: push ai/<task> only, you open the PR
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project

MSG=""; GATE=1; TO="$SHIP_TARGET"
while [ $# -gt 0 ]; do
  case "$1" in
    -m) MSG="$2"; shift 2 ;;
    --skip-gate) GATE=0; shift ;;
    --to) TO="$2"; shift 2 ;;
    *) die "usage: scripts/ship.sh -m \"message\" [--skip-gate] [--to staging|branch]" ;;
  esac
done
[ -n "$MSG" ] || die "a commit message is required: -m \"message\""
[ -n "$(git -C "$CODE_DIR" status --porcelain)" ] || die "nothing to ship (no changes in workspace/code)"

if [ "$GATE" = 1 ]; then
  "$ROOT/scripts/test-integrity.sh" && "$ROOT/scripts/security-check.sh" && "$ROOT/scripts/run-tests.sh" all || die "gate failed; nothing was shipped"
fi

cd "$CODE_DIR"
if [ "$TO" = staging ]; then
  BR="$STAGING_BRANCH"
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$BR" ] || "$ROOT/scripts/branch-setup.sh" || die "could not get onto the $BR branch"
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$BR" ] || die "not on '$BR' (uncommitted changes block switching). Run scripts/branch-setup.sh"
else
  BR="ai/change-$(date +%Y%m%d-%H%M%S)"; git checkout -q -b "$BR"
fi
git add -A
git commit -q -m "$MSG" || die "commit failed"
git ls-remote --exit-code --heads origin "$BR" >/dev/null 2>&1 && git pull --no-rebase --no-edit -q origin "$BR"
git push -u origin "$BR" || die "push failed (check: gh auth status)"
if [ "$TO" = staging ]; then ok "Pushed to origin/$BR. GitHub CI/CD now tests, deploys staging and promotes to live."
else ok "Pushed $BR. Open a PR: gh pr create --base staging"; fi
