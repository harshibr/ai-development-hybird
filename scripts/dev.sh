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
 Flow    : describe a feature/fix -> Claude codes it + writes tests in $TESTS_SUBDIR/ and runs them.
           NOTHING is pushed until YOU say so. Tell Claude:
             "push to staging"       -> checks + tests, then pushed to $STAGING_BRANCH (GitHub tests it)
             "move to production"    -> staging -> production, only if GitHub's tests for staging are green
             "push to both"          -> staging, wait for green, then production

EOF
cd "$ROOT" && exec claude "$@"
