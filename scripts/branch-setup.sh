#!/usr/bin/env bash
# Make workspace/code sit on the staging branch, so every task is built on top of staging and pushed to it.
#   - staging exists on GitHub  -> check it out and bring it up to date
#   - staging does NOT exist    -> create it from the current (default) branch; GitHub gets it with the first push
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
cd "$CODE_DIR"
MAIN="$(git -C "$CODE_DIR" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"; MAIN="${MAIN:-main}"
# bring the release branch into staging, so promotion later is a clean merge (PR merges on GitHub make them drift apart)
sync_main() {
  [ "$(git rev-parse --abbrev-ref HEAD)" = "$S" ] || return 0
  git show-ref --verify --quiet "refs/remotes/origin/$MAIN" || return 0
  git merge-base --is-ancestor "origin/$MAIN" HEAD 2>/dev/null && return 0
  [ -z "$(git status --porcelain --untracked-files=no)" ] || { warn "Uncommitted changes: not syncing '$MAIN' into '$S' now"; return 0; }
  if git merge --no-edit -q "origin/$MAIN" >/dev/null 2>&1; then ok "Brought '$MAIN' into '$S' (they had drifted apart)"
  else git merge --abort 2>/dev/null; warn "'$MAIN' and '$S' conflict. Resolve in workspace/code: git merge origin/$MAIN"; fi
}
S="$STAGING_BRANCH"; cur="$(git rev-parse --abbrev-ref HEAD)"
git fetch -q origin 2>/dev/null || warn "cannot reach GitHub (offline?); using local state"
if [ "$cur" = "$S" ]; then
  git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1 && git pull --ff-only -q origin "$S" 2>/dev/null
  sync_main; ok "On branch '$S'"; exit 0
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  warn "Uncommitted changes in workspace/code: staying on '$cur'. Ship or discard them, then run scripts/branch-setup.sh"; exit 0
fi
if git ls-remote --exit-code --heads origin "$S" >/dev/null 2>&1; then
  if git show-ref --verify --quiet "refs/heads/$S"; then git checkout -q "$S" && git pull --ff-only -q origin "$S" 2>/dev/null
  else git checkout -q -b "$S" "origin/$S"; fi
  ok "Using the existing '$S' branch from GitHub"; sync_main
else
  { git show-ref --verify --quiet "refs/heads/$S" && git checkout -q "$S"; } || git checkout -q -b "$S"
  ok "No '$S' branch on GitHub yet: created it from '$cur'. It will appear on GitHub with your first push."
  echo "   (Different name? set STAGING_BRANCH in config/project.env. Prefer a branch per task? set SHIP_TARGET=branch.)"
fi
