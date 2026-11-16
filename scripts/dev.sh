#!/usr/bin/env bash
# Start a working session: the app running for browser access + Claude with AUTOMATIC test-and-ship.
#   scripts/dev.sh [claude args...]
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
# First run for this project: let Claude read the README/code and work out how to run it.
if [ ! -f "$ROOT/config/generated.env" ] && [ -z "${ONBOARD_TRIED:-}" ]; then
  "$ROOT/scripts/onboard.sh" || warn "Onboarding failed; set START_CMD etc. in config/project.env"
  ONBOARD_TRIED=1 exec "$ROOT/scripts/dev.sh" "$@"
fi
command -v claude >/dev/null || die "Claude Code CLI not found. Install it, then run 'claude' once and use /login"
command -v gh >/dev/null && ! gh auth status >/dev/null 2>&1 && warn "GitHub is not logged in; shipping will fail. Run: gh auth login"

[ "$SHIP_TARGET" = staging ] && "$ROOT/scripts/branch-setup.sh"
"$ROOT/scripts/app.sh" start || warn "App did not start; Claude can still work on the code."
cat <<EOF

━━━ Development server ━━━
 Project : $(git -C "$CODE_DIR" remote get-url origin 2>/dev/null)  [$(git -C "$CODE_DIR" rev-parse --abbrev-ref HEAD)]
 App     : $BASE_URL   (open in your browser)
 Flow    : you describe a feature/fix -> Claude codes it + writes tests in $TESTS_SUBDIR/
           -> when Claude stops: integrity + security + unit + API + browser tests
           -> pass: pushed to GitHub ($SHIP_TARGET: $([ "$SHIP_TARGET" = staging ] && echo "$STAGING_BRANCH" || echo "own branch per task")), CI/CD tests, deploys staging, then live
           -> fail: Claude gets the report and fixes it (max 3 rounds)

EOF
export AUTO_SHIP=1
cd "$ROOT" && exec claude "$@"
