#!/usr/bin/env bash
# Push ONLY when the developer asks for it. Nothing in this system pushes by itself any more.
#   scripts/release.sh staging    [-m "message"] [--skip-gate]    run the checks, commit, push to the staging branch
#   scripts/release.sh production [--no-ci-check]                 move what is on staging to production (the main branch)
#   scripts/release.sh both       [-m "message"] [--skip-gate]    staging first, wait until GitHub's tests pass, then production
#   scripts/release.sh rollback local|staging|production|both [--to <tag|commit> | --back N] [--yes] [--no-tests]
#                                 --back N = go back exactly N commits (default without --to/--back: the last good tagged version)
#                                 go back to the last good version with NEW commits (history is never erased, nothing is forced).
#                                 Without --yes it only shows a PREVIEW. Good versions are tagged: staging-ok/<time>-<sha>, production/<time>-<sha>.
# Every push, production move and rollback is appended to logs/releases.log.
# staging    : integrity + security + unit/API/browser tests locally, then commit and push. GitHub tests it (and deploys staging if configured).
# production : refuses unless staging is already on GitHub AND GitHub's tests for that exact commit are green AND it can be a
#              straight move forward of the main branch (no overwrite). Deploying to live servers is done by the pipeline on that push.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project

WHAT="${1:-}"; shift || true
KIND=""; if [ "$WHAT" = rollback ]; then KIND="${1:-}"; shift || true; fi
MSG=""; GATE=1; CICHECK=1; TO=""; YES=0; NOTESTS=0; BACK=""
while [ $# -gt 0 ]; do
  case "$1" in
    -m) MSG="$2"; shift 2 ;;
    --skip-gate) GATE=0; shift ;;
    --no-ci-check) CICHECK=0; shift ;;
    --to) TO="${2:-}"; shift 2 ;;
    --back) BACK="${2:-1}"; shift 2 ;;
    --yes) YES=1; shift ;;
    --no-tests) NOTESTS=1; shift ;;
    *) die "usage: scripts/release.sh staging|production|both [-m \"message\"] [--skip-gate] [--no-ci-check] | rollback local|staging|production|both [--to ref] [--yes]" ;;
  esac
done
case "$WHAT" in staging|production|both|rollback) ;; *) die "usage: scripts/release.sh staging|production|both [-m \"message\"] | rollback local|staging|production|both [--to ref] [--yes]" ;; esac

S="$STAGING_BRANCH"
MAIN="$(git -C "$CODE_DIR" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"; MAIN="${MAIN:-${BRANCH:-main}}"

log_event() { printf '%s\t%s\t%s\t%s\n' "$(date -Is)" "$1" "${2:-}" "${3:-}" >> "$LOG_DIR/releases.log"; }

# Mark a version as good: tag it and publish the tag, so "last good" is a fact, not a guess.
tag_release() { # prefix sha
  local name="$1/$(date +%Y%m%d-%H%M%S)-${2:0:7}"
  git -C "$CODE_DIR" tag "$name" "$2" 2>/dev/null || return 0
  git -C "$CODE_DIR" push -q origin "refs/tags/$name" 2>/dev/null || warn "tag $name was created locally but not pushed"
  info "marked as a good version: $name"
}

# Wait until GitHub's pipeline for a commit has finished. Returns 0 only when it succeeded.
wait_ci() { # sha
  local sha="$1" i out
  command -v gh >/dev/null && gh auth status >/dev/null 2>&1 || { warn "gh CLI not available/logged in: cannot read GitHub's test result"; return 2; }
  info "Waiting for GitHub's tests on ${sha:0:7} (up to 20 minutes) ..."
  # A commit can have several runs (more than one workflow, or a re-run). Take the LATEST run of each workflow; the commit is
  # green only when all of them finished green. One red workflow fails it at once; unfinished ones keep us waiting.
  for i in $(seq 1 120); do
    out="$(cd "$CODE_DIR" && gh run list --branch "$S" --commit "$sha" --limit 50 --json databaseId,workflowName,status,conclusion -q '
      group_by(.workflowName) | map(max_by(.databaseId)) |
      if length == 0 then "none"
      elif any(.[]; .status == "completed" and .conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral") then "failed"
      elif any(.[]; .status != "completed") then "pending"
      else "success" end' 2>/dev/null)"
    case "$out" in
      success) ok "GitHub's tests passed for ${sha:0:7}"; return 0 ;;
      failed) warn "GitHub's tests did NOT pass for ${sha:0:7}. See the Actions tab."; return 1 ;;
      ""|none) [ "$i" -gt 9 ] && { warn "no GitHub run found for ${sha:0:7} (no workflow, or it did not start)"; return 2; } ;;
    esac
    sleep 10
  done
  warn "timed out waiting for GitHub"; return 2
}

do_staging() {
  "$ROOT/scripts/branch-setup.sh" || die "could not get onto '$S'"
  cd "$CODE_DIR"
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$S" ] || die "not on '$S' (uncommitted changes block switching). Run scripts/branch-setup.sh"
  if [ -n "$(git status --porcelain)" ]; then
    [ -n "$MSG" ] || MSG="AI: $(git status --porcelain | awk '{print $2}' | head -3 | paste -sd, -)"
    if [ "$GATE" = 1 ]; then
      # The gate runs the RELATED tests only (the scope declared while working, see run-tests.sh related). The FULL suite runs on
      # GitHub's runner after the push, and its result decides whether staging is deployed and whether production is allowed.
      SCOPE_REC="$(sed -n 's/.*"scope":"\([^"]*\)".*/\1/p' "$RUN_DIR/scope.json" 2>/dev/null)"
      info "Running the quality gate (integrity, security, related tests${SCOPE_REC:+: scope $SCOPE_REC}; GitHub runs the full suite) ..."
      "$ROOT/scripts/test-integrity.sh" && "$ROOT/scripts/security-check.sh" && "$ROOT/scripts/run-tests.sh" related ${SCOPE_REC:+--scope "$SCOPE_REC"} \
        || die "Gate failed: NOTHING was pushed. Fix the problems above, then run this again."
    else warn "skipping the gate (--skip-gate)"; fi
    git add -A && git commit -q -m "$MSG" || die "commit failed"
    ok "Committed: $MSG"
  else
    git fetch -q origin 2>/dev/null
    if git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1 && [ "$(git rev-list --count "origin/$S..HEAD")" = 0 ]; then
      ok "'$S' on GitHub is already up to date. Nothing to push."; return 0
    fi
    info "No new changes; pushing the commits that are not on GitHub yet"
  fi
  # Bring in what is already on GitHub's staging. On the very first push the branch does not exist there yet: nothing to pull.
  if git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1; then
    if ! git pull --no-rebase --no-edit -q origin "$S" 2>/dev/null; then
      if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
        git merge --abort 2>/dev/null
        die "GitHub's $S has changes that conflict with yours. Resolve in workspace/code (git pull origin $S), then run this again."
      fi
      die "Could not get GitHub's '$S' (network or login problem? check: gh auth status). Nothing was pushed."
    fi
  fi
  git push -u origin "$S" || die "push failed (check: gh auth status)"
  log_event staging-push "$(git rev-parse HEAD)" "$MSG"
  if [ "$WHAT" = both ]; then ok "Pushed to origin/$S. GitHub now tests it."; else ok "Pushed to origin/$S. GitHub now tests it. Production is NOT touched."; fi
}

do_production() {
  cd "$CODE_DIR"; git fetch -q origin 2>/dev/null || die "cannot reach GitHub"
  git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1 || die "'$S' is not on GitHub. Push to staging first: scripts/release.sh staging"
  local sha; sha="$(git rev-parse "origin/$S")"
  if git show-ref --verify --quiet "refs/heads/$S" && [ "$(git rev-parse "$S")" != "$sha" ]; then
    die "Your local '$S' differs from GitHub's. Push to staging first: scripts/release.sh staging"
  fi
  if [ "$CICHECK" = 1 ]; then
    wait_ci "$sha"; rc=$?
    [ "$rc" = 0 ] && tag_release staging-ok "$sha"
    [ "$rc" = 0 ] || { [ "$rc" = 1 ] && die "Staging failed its tests: NOT moving to production."; die "Could not confirm GitHub's tests are green: NOT moving to production. (To override knowingly: --no-ci-check)"; }
  else warn "not checking GitHub's test result (--no-ci-check)"; fi
  if git show-ref --verify --quiet "refs/remotes/origin/$MAIN" && ! git merge-base --is-ancestor "origin/$MAIN" "$sha"; then
    die "'$MAIN' has commits that '$S' does not (the branches drifted apart). Run scripts/branch-setup.sh, then scripts/release.sh staging, wait for green, then production again."
  fi
  git ls-remote --exit-code --heads origin "$MAIN" >/dev/null 2>&1 && [ "$(git rev-parse "origin/$MAIN")" = "$sha" ] && { ok "Production ('$MAIN') already has this commit. Nothing to do."; return 0; }
  git push origin "$sha:refs/heads/$MAIN" || die "push to '$MAIN' failed (branch protection?)"
  tag_release production "$sha"; log_event production-push "$sha" "from $S"
  ok "Production ('$MAIN') now equals staging (${sha:0:7}). GitHub deploys it to the live server if LIVE_URL is configured."
}


# ---------------------------------------------------------------- rollback
# Latest good tag that is part of <tip>'s history and is not the tip itself.
pick_target() { # tip patterns...
  local tip="$1" tipsha t; shift; tipsha="$(git rev-parse "$tip")"
  git tag --merged "$tip" --list "$@" | while read -r t; do
    [ "$(git rev-parse "$t^{commit}")" = "$tipsha" ] && continue
    echo "${t#*/} $t"
  done | sort -r | head -1 | awk '{print $2}'
}

on_staging() { # get the working folder onto a clean, up-to-date local staging branch
  if git show-ref --verify --quiet "refs/heads/$S"; then
    [ "$(git rev-parse "$S")" = "$(git rev-parse "origin/$S")" ] || die "Local '$S' differs from GitHub's. Run scripts/release.sh staging first (or scripts/branch-setup.sh)."
    [ "$(git rev-parse --abbrev-ref HEAD)" = "$S" ] || git checkout -q "$S" || die "could not switch to '$S'"
  else git checkout -q -b "$S" "origin/$S" || die "could not create '$S'"; fi
}

rb_local() {
  local target ts dirty; ts="$(date +%Y%m%d-%H%M%S)"; target="$(git rev-parse HEAD)"
  if [ -n "$BACK" ] && [ -z "$TO" ]; then TO="$(git rev-parse --verify -q "HEAD~$BACK")" || die "there are not $BACK commits to go back"; fi
  if [ -n "$TO" ]; then target="$(git rev-parse --verify -q "$TO^{commit}")" || die "unknown version for --to: $TO"; fi
  dirty="$(git status --porcelain)"
  if [ -z "$dirty" ] && [ "$target" = "$(git rev-parse HEAD)" ]; then ok "Nothing to roll back locally (no changes since the last commit)."; return 0; fi
  info "LOCAL rollback will return workspace/code to ${target:0:7} ($(git log -1 --format=%s "$target"))"
  [ -n "$dirty" ] && { echo "Uncommitted changes that will be removed (a copy is saved first):"; git status --short; }
  [ "$target" != "$(git rev-parse HEAD)" ] && { echo "Local commits that will be moved off the branch (kept on a backup branch):"; git log --oneline "$target..HEAD"; }
  [ "$YES" = 1 ] || { info "PREVIEW only. Nothing changed. To do it: scripts/release.sh rollback local${TO:+ --to $TO} --yes"; return 0; }
  local snap="$ROOT/backups/rollback-$ts"; mkdir -p "$snap"
  git rev-parse HEAD > "$snap/head.txt"
  git diff HEAD > "$snap/changes.patch"
  if [ -n "$(git ls-files --others --exclude-standard)" ]; then
    git ls-files -z --others --exclude-standard | tar --null -T - -czf "$snap/untracked-files.tar.gz" || die "could not save the new files; nothing was changed"
  fi
  [ "$target" != "$(git rev-parse HEAD)" ] && git branch "rollback-backup-$ts" HEAD
  git reset -q --hard "$target" && git clean -fdq
  log_event rollback-local "$target" "snapshot $snap"
  ok "Local folder is back at ${target:0:7}. Your previous work is saved in backups/rollback-$ts/ (changes.patch, untracked-files.tar.gz${TO:+, and branch rollback-backup-$ts})."
  if [ "$NOTESTS" = 0 ]; then info "Running the tests on the rolled-back code ..."; "$ROOT/scripts/run-tests.sh" all || warn "tests failed or the app is not running; check before relying on this version"; fi
}

rb_remote() {
  local kind="$1" tip target tipname R msg
  [ -z "$(git status --porcelain)" ] || die "There are uncommitted changes. First run: scripts/release.sh rollback local (it saves them), then try again."
  git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1 || die "'$S' is not on GitHub: nothing to roll back there."
  if [ "$kind" = staging ]; then
    tipname="$S"; tip="$(git rev-parse "origin/$S")"
  else
    git ls-remote --exit-code --heads origin "$MAIN" >/dev/null 2>&1 || die "'$MAIN' is not on GitHub: nothing to roll back there."
    tipname="$MAIN"; tip="$(git rev-parse "origin/$MAIN")"
  fi
  if [ -n "$BACK" ] && [ -z "$TO" ]; then
    [[ "$BACK" =~ ^[1-9][0-9]*$ ]] || die "--back needs a number, e.g. --back 1"
    TO="$(git rev-parse --verify -q "$tip~$BACK")" || die "there are not $BACK commits to go back on '$tipname'"
  fi
  if [ -n "$TO" ]; then
    target="$(git rev-parse --verify -q "$TO^{commit}")" || die "unknown version for --to: $TO"
    git merge-base --is-ancestor "$target" "$tip" || die "$TO is not part of the history of '$tipname'; cannot roll back to it."
  else
    if [ "$kind" = staging ]; then target="$(cd "$CODE_DIR" && pick_target "origin/$S" 'staging-ok/*' 'production/*')"
    else target="$(cd "$CODE_DIR" && pick_target "origin/$MAIN" 'production/*')"; fi
    [ -n "$target" ] || die "No earlier good version is recorded yet (they are tagged when staging passes and is moved to production). Pick one: scripts/release.sh rollback $kind --to <commit>  (see: git log --oneline)"
    info "Last good version: $(git tag --points-at "$target" | grep -E '^(staging-ok|production)/' | tail -1)"
    target="$(git rev-parse "$target^{commit}")"
  fi
  if git diff --quiet "$target" "$tip" && { [ "$kind" != both ] || git diff --quiet "$target" "origin/$S"; }; then ok "Already exactly the code of ${target:0:7}. Nothing to roll back."; return 0; fi

  echo; info "ROLLBACK $kind: '$tipname' goes from ${tip:0:7} back to the code of ${target:0:7} ($(git log -1 --format=%s "$target"))"
  echo "Changes that will be undone:"; git log --oneline "$target..$tip" | head -30
  if [ "$kind" = both ]; then echo "...and on '$S':"; git log --oneline "$target..origin/$S" | head -30; fi
  git diff --stat "$target" "$tip" | tail -n 12
  local risky; risky="$(git diff --name-only "$target" "$tip" | grep -Ei 'migrat|schema|\.sql$|prisma|alembic|seed' || true)"
  if [ -n "$risky" ]; then
    warn "These changes touch database-related files:"; echo "$risky" | sed 's/^/    /'
    warn "Rolling back returns the CODE, not the DATA. Latest backup: $(ls -1t "$ROOT/backups" 2>/dev/null | head -1) (scripts/backup.sh list)"
  fi
  case "$kind" in
    production) echo "Then '$S' will be brought in line (the revert is merged into it), so the bad change cannot come back." ;;
    both)       echo "Both '$S' and '$MAIN' will end up with the same code. History is kept: this adds one new commit." ;;
  esac
  [ "$YES" = 1 ] || { info "PREVIEW only. Nothing changed. To do it: scripts/release.sh rollback $kind${TO:+ --to $TO} --yes"; return 0; }

  msg="Rollback: return to ${target:0:7} (undo ${tip:0:7})"
  git fetch -q origin 2>/dev/null
  case "$kind" in
    staging)
      on_staging
      R="$(git commit-tree "$target^{tree}" -p "$tip" -m "$msg")" && git merge --ff-only -q "$R" || die "could not create the rollback commit"
      git push origin "$S" || die "push failed (check: gh auth status)"
      log_event rollback-staging "$R" "to $target"
      ok "Staging rolled back (new commit ${R:0:7}). Production is untouched."
      if [ "$NOTESTS" = 0 ]; then wait_ci "$R" && tag_release staging-ok "$R"; fi ;;
    production)
      R="$(git commit-tree "$target^{tree}" -p "$tip" -m "$msg")" || die "could not create the rollback commit"
      git push origin "$R:refs/heads/$MAIN" || die "push to '$MAIN' failed (branch protection?)"
      tag_release production "$R"; log_event rollback-production "$R" "to $target"
      ok "Production ('$MAIN') rolled back (new commit ${R:0:7}). GitHub deploys it if LIVE_URL is configured."
      if git show-ref --verify --quiet "refs/remotes/origin/$S"; then
        info "Bringing '$S' in line ..."
        on_staging
        if git merge --no-edit -q "$R" 2>/dev/null; then git push origin "$S" && ok "'$S' now includes the rollback."
        else git merge --abort 2>/dev/null; warn "'$S' has later changes that conflict with the rollback. Production IS rolled back. Align staging by hand: git merge origin/$MAIN"; fi
      fi
      if [ "$NOTESTS" = 0 ] && [ -n "${LIVE_URL:-}" ]; then "$ROOT/scripts/run-tests.sh" smoke --target live || warn "smoke test on live failed; check production now"; fi ;;
    both)
      on_staging
      R="$(git commit-tree "$target^{tree}" -p "$(git rev-parse "$S")" -m "$msg")" && git merge --ff-only -q "$R" || die "could not create the rollback commit"
      git merge-base --is-ancestor "origin/$MAIN" "$R" || { git reset -q --hard "origin/$S"; die "'$MAIN' has commits that '$S' does not. Roll back production alone first: scripts/release.sh rollback production --yes"; }
      git push origin "$S" || die "push to '$S' failed"
      git push origin "$R:refs/heads/$MAIN" || die "push to '$MAIN' failed (branch protection?)"
      tag_release production "$R"; log_event rollback-both "$R" "to $target"
      ok "Staging and production both rolled back to the code of ${target:0:7} (same commit ${R:0:7})."
      if [ "$NOTESTS" = 0 ]; then wait_ci "$R" && tag_release staging-ok "$R"; fi ;;
  esac
}

do_rollback() {
  cd "$CODE_DIR"
  git fetch -q --tags origin 2>/dev/null || warn "cannot reach GitHub; using what is known locally"
  case "$KIND" in
    local) rb_local ;;
    staging|production|both) rb_remote "$KIND" ;;
    *) die "usage: scripts/release.sh rollback local|staging|production|both [--to <tag|commit>] [--yes]" ;;
  esac
}

case "$WHAT" in
  rollback)   do_rollback ;;
  staging)    do_staging ;;
  production) do_production ;;
  both)       do_staging && do_production ;;
esac
