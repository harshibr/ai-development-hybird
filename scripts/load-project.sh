#!/usr/bin/env bash
# Clone the project you want to work on into workspace/code and prepare it for AI development.
#   scripts/load-project.sh <repo-url|local-path> [--branch name] [--force] [--no-onboard]
# One project is active at a time. Refuses to discard uncommitted work unless --force.
# Branch: the repo's default branch unless --branch is given.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

URL=""; REF=""; FORCE=0; ONBOARD=1
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) REF="$2"; shift 2 ;;
    --force)  FORCE=1; shift ;;
    --no-onboard) ONBOARD=0; shift ;;
    -*)       die "unknown option $1" ;;
    *)        URL="$1"; shift ;;
  esac
done
[ -n "$URL" ] || die "usage: scripts/load-project.sh <repo-url|local-path> [--branch name] [--force] [--no-onboard]"

if [ -d "$CODE_DIR/.git" ]; then
  if [ -n "$(git -C "$CODE_DIR" status --porcelain)" ] && [ "$FORCE" != 1 ]; then
    git -C "$CODE_DIR" status --short
    die "workspace/code has uncommitted work. Ship it, or re-run with --force to discard."
  fi
  "$ROOT/scripts/app.sh" stop >/dev/null 2>&1 || true
  # Move the old clone aside instead of deleting it.
  mv "$CODE_DIR" "$ROOT/backups/previous-project-$(date +%Y%m%d-%H%M%S)" && mkdir -p "$CODE_DIR" && touch "$CODE_DIR/.gitkeep"
  warn "Previous project moved to backups/"
fi
rm -f "$ROOT/config/generated.env" "$ROOT/config/active.env"   # settings belong to the previous project

info "Cloning $URL ${REF:+($REF) }into workspace/code"
TMP="$ROOT/.run/clone"; [ -e "$TMP" ] && mv "$TMP" "$ROOT/.run/clone.old.$$"
git clone ${REF:+--branch "$REF"} "$URL" "$TMP" || die "clone failed"
REF="$(git -C "$TMP" rev-parse --abbrev-ref HEAD)"
rm -f "$CODE_DIR/.gitkeep"; rmdir "$CODE_DIR" 2>/dev/null; mv "$TMP" "$CODE_DIR"

printf '# written by scripts/load-project.sh\nREPO_URL=%s\nBRANCH=%s\n' "$URL" "$REF" > "$ROOT/config/active.env"

# Your overrides for THIS project live in their own file, so they never leak into another project (and are still there when you come back).
PROJECT_KEY="$(project_key)"; PROJECT_ENV_FILE="config/projects/${PROJECT_KEY:-<project>}.env"
if [ -n "$PROJECT_KEY" ]; then
  mkdir -p "$ROOT/config/projects"
  if [ ! -f "$ROOT/$PROJECT_ENV_FILE" ]; then
    cat > "$ROOT/$PROJECT_ENV_FILE" <<EOF
# OVERRIDES FOR THIS PROJECT ONLY ($URL). Written by scripts/load-project.sh; kept when you load another project.
# scripts/onboard.sh makes Claude read the project and writes the run settings to config/generated.env (regenerated on every load).
# Anything you set here wins over what Claude generated. Empty values are ignored. Wrap values with spaces in single quotes.
# This file is only READ as KEY=VALUE text, never executed. Secrets do not belong here: use .env.
# Settings shared by ALL projects go in config/project.env.
#START_CMD=
#INSTALL_CMD=
#UNIT_TEST_CMD=
#PORT=
#HEALTH_PATH=
#STAGING_URL=
#STAGING_API_URL=
#LIVE_URL=
#LIVE_API_URL=
#TESTS_SUBDIR=tests
# Local dev database only: delete the fake test users (and their records). Runs before every local test run.
#TEST_DATA_CLEAN_CMD=
EOF
    ok "Created $PROJECT_ENV_FILE for this project's overrides"
  else
    ok "Using your saved overrides for this project: $PROJECT_ENV_FILE"
  fi
fi

# Local-only ignores so tool output never gets committed
printf '%s\n' node_modules/ playwright-report/ test-results/ CLAUDE.local.md >> "$CODE_DIR/.git/info/exclude"

# Rules for Claude, inside the project (local only, not committed)
cp "$ROOT/docs/project-rules.md" "$CODE_DIR/CLAUDE.local.md"

# Seed the automated test harness INTO the project, so tests are pushed with the code.
TESTS_SUBDIR="${TESTS_SUBDIR:-tests}"; TEST_DIR="$CODE_DIR/$TESTS_SUBDIR"
if [ ! -e "$TEST_DIR" ]; then
  mkdir -p "$TEST_DIR" && cp -r "$ROOT/templates/tests/." "$TEST_DIR/"
  ok "Seeded browser/API test harness into $TESTS_SUBDIR/ (committed with your first change)"
elif [ ! -f "$TEST_DIR/playwright.config.js" ]; then
  warn "The project already has '$TESTS_SUBDIR/' without our harness. Set TESTS_SUBDIR=<other name> in config/project.env and re-run load-project."
fi
ok "Loaded $(basename "$URL" .git) on branch $REF"

"$ROOT/scripts/project-report.sh"

# Claude reads the README/code and works out how to run it
if [ "$ONBOARD" = 1 ]; then
  "$ROOT/scripts/onboard.sh" --force || warn "Automatic onboarding failed. Fix as described above, then run: scripts/onboard.sh --force"
fi
"$ROOT/scripts/seed-pipeline.sh"
"$ROOT/scripts/branch-setup.sh"
echo "   Next: scripts/dev.sh"
