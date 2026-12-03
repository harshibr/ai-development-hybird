#!/usr/bin/env bash
# Run test cases. They live in the project (workspace/code/tests) and are pushed with it.
#   scripts/run-tests.sh [unit|api|e2e|smoke|all|related|focus <word>] [--scope module,..] [--target dev|staging|live] [--url https://...] [--api-url https://...] [--headed]
#   related  (dev only) the fast loop: tests of what really changed in git + related modules (tests/modules.json); unknown/shared => all
#            needs --scope <module> (or any): the part of the app the task belongs to. It is recorded; the gate checks it.
#   focus X  (dev only) only test files whose path contains X
#   unit   the project's own unit tests (UNIT_TEST_CMD)
#   api    API tests (Playwright request client)
#   e2e    browser tests in Chromium + Firefox
#   smoke  read-only browser tests tagged @smoke (the only suite allowed against live)
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project

SUITE="all"; TARGET="dev"; HEADED=""; URL_OVERRIDE=""; API_OVERRIDE=""; FOCUS=""; SCOPE=""
while [ $# -gt 0 ]; do
  case "$1" in
    unit|api|e2e|smoke|all|related) SUITE="$1"; shift ;;
    focus) SUITE=focus; FOCUS="${2:-}"; [ -n "$FOCUS" ] || die "usage: scripts/run-tests.sh focus <word or test file name>"; shift 2 ;;
    --scope) SCOPE="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;;
    --url) URL_OVERRIDE="$2"; shift 2 ;;
    --api-url) API_OVERRIDE="$2"; shift 2 ;;
    --headed) HEADED="--headed"; shift ;;
    *) die "usage: scripts/run-tests.sh [unit|api|e2e|smoke|all|related|focus <word>] [--scope module,...] [--target dev|staging|live] [--url https://...] [--api-url https://...] [--headed]" ;;
  esac
done
[ "$TARGET" = live ] && [ "$SUITE" != smoke ] && die "On live only the read-only 'smoke' suite is allowed"
{ [ "$SUITE" = related ] || [ "$SUITE" = focus ]; } && [ "$TARGET" != dev ] && die "'$SUITE' is for local development only. Staging and live always run the full suite (all or smoke)"
if [ -n "$URL_OVERRIDE" ]; then [ "$TARGET" != dev ] || die "--url needs --target staging or --target live (live runs read-only smoke tests only)"; URL="$URL_OVERRIDE"; else URL="$(target_url "$TARGET")"; fi; fail=0
# API on a different address than the page (e.g. page on Vercel, API on Render): STAGING_API_URL / LIVE_API_URL or --api-url
API_URL_USE="$API_OVERRIDE"
if [ -z "$API_URL_USE" ]; then case "$TARGET" in staging) API_URL_USE="${STAGING_API_URL:-}" ;; live) API_URL_USE="${LIVE_API_URL:-}" ;; esac; fi

run_unit() {
  [ -n "${UNIT_TEST_CMD:-}" ] || { warn "no unit tests configured (UNIT_TEST_CMD)"; return 0; }
  info "UNIT tests: $UNIT_TEST_CMD"
  (cd "$CODE_DIR" && bash -c "$UNIT_TEST_CMD") || fail=1
}

prepare_pw() {
  [ -f "$TEST_DIR/playwright.config.js" ] || die "No test harness in $TESTS_SUBDIR/. Re-run scripts/load-project.sh or copy templates/tests"
  [ -d "$TEST_DIR/node_modules" ] || { info "Installing test tooling"; (cd "$TEST_DIR" && npm install --no-audit --no-fund) || die "npm install failed in $TESTS_SUBDIR"; }
  if [ "$1" = browsers ] && [ ! -f "$RUN_DIR/browsers.ok" ]; then
    info "Installing Playwright browsers (first time only)"
    (cd "$TEST_DIR" && npx playwright install chromium firefox) && touch "$RUN_DIR/browsers.ok" || die "browser install failed"
  fi
}

run_pw() { # label needs(browsers|none) playwright-args...
  local label="$1" needs="$2"; shift 2
  prepare_pw "$needs"
  info "$label tests against $URL"
  (cd "$TEST_DIR" && BASE_URL="$URL" API_URL="$API_URL_USE" EXPECT_COMMIT="${EXPECT_COMMIT:-}" HEALTH_PATH="$HEALTH_PATH" npx playwright test $HEADED "$@") || fail=1
}

# Local (dev) runs ALWAYS restart the app first, so the tests hit the code as it is now, never a stale backend/frontend
# from before the last change. (Quick re-runs with no code change: AIDEV_NO_RESTART=1)
if [ "$TARGET" = dev ] && [ "$SUITE" != unit ]; then
  alive() { curl -fsS -o /dev/null --max-time 3 "$URL${HEALTH_PATH}" 2>/dev/null; }
  if [ "${AIDEV_NO_RESTART:-0}" = 1 ]; then
    alive || { info "App not running; starting it"; "$ROOT/scripts/app.sh" start || die "cannot start the app"; }
  else
    info "Restarting the app so the tests run against the current code"
    "$ROOT/scripts/app.sh" stop
    sleep 1
    alive && die "Something still answers on $URL after stopping the app: an old copy was started outside scripts/app.sh. Stop it (check the port with: ss -ltnp), then run again. Testing it would test OLD code."
    "$ROOT/scripts/app.sh" start || die "cannot start the app"
  fi
  "$ROOT/scripts/clean-test-data.sh" || true   # local dev database only; removes the fake users earlier runs left behind
fi

# related / focus: the fast loop while developing. GitHub's pipeline and `release.sh` always run the FULL suite.
#   related  the tests of what really changed (git diff) + the modules they need / that need them + the always-list
#            (tests/modules.json). An unknown or shared file, or a missing map, runs EVERYTHING.
#   focus X  only test files whose path contains X
if [ "$SUITE" = related ] || [ "$SUITE" = focus ]; then
  TOTAL="$(cd "$TEST_DIR" && find . -name '*.spec.js' -not -path './node_modules/*' | wc -l | tr -d ' ')"
  if [ "$SUITE" = focus ]; then
    SEL="$(cd "$TEST_DIR" && find . -name '*.spec.js' -not -path './node_modules/*' | sed 's#^\./##' | grep -iF -- "$FOCUS" | sort)"
    [ -n "$SEL" ] || die "no test file matches '$FOCUS'"
    WHY="files matching '$FOCUS'"; MODE=sel
  else
    command -v node >/dev/null || die "node is needed for 'related'"
    # SCOPE: the module this task belongs to, declared BEFORE working. Required once the map has modules. 'any' = a change that spans several.
    MODS="$(node -e 'try{console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).modules||{}).join(" "))}catch(e){}' "$TEST_DIR/modules.json" 2>/dev/null)"
    if [ -n "$MODS" ]; then
      [ -n "$SCOPE" ] || die "'related' needs --scope <module>: say which part of the app this task belongs to. Modules: $MODS (or --scope any for a change that really spans several). Example: scripts/run-tests.sh related --scope $(echo "$MODS" | cut -d' ' -f1)"
      for s in ${SCOPE//,/ }; do
        [ "$s" = any ] || [[ " $MODS " == *" $s "* ]] || die "unknown module '$s' in --scope. Modules in $TESTS_SUBDIR/modules.json: $MODS (or: any)"
      done
    fi
    if [ -n "$SCOPE" ]; then   # remember the declaration, tied to the current commit; the gate (test-integrity.sh) checks it
      printf '{"scope":"%s","head":"%s"}\n' "${SCOPE//[^A-Za-z0-9_.,-]/}" "$(git -C "$CODE_DIR" rev-parse HEAD 2>/dev/null || echo none)" > "$RUN_DIR/scope.json"
    fi
    SCOPE_ARG=""; { [ -n "$SCOPE" ] && [ "$SCOPE" != any ]; } && SCOPE_ARG="$SCOPE"
    SELOUT="$(node "$ROOT/scripts/select-tests.js" "$CODE_DIR" "$TESTS_SUBDIR" ${SCOPE_ARG:+--scope "$SCOPE_ARG"})" || die "could not work out the related tests"
    MODE="$(printf '%s\n' "$SELOUT" | sed -n 's/^MODE=//p')"; WHY="$(printf '%s\n' "$SELOUT" | sed -n 's/^WHY=//p')"
    SEL="$(printf '%s\n' "$SELOUT" | sed -n 's/^TEST=//p')"
    printf '%s\n' "$SELOUT" | sed -n 's/^NOTE=//p' | while IFS= read -r n; do warn "$n"; done
    printf '%s\n' "$SELOUT" | sed -n 's/^MODULE=/   module: /p'
  fi
  if [ "$MODE" = all ]; then
    warn "RELATED: running ALL tests ($WHY)"; SUITE=all
  else
    N="$(printf '%s\n' "$SEL" | grep -c . || true)"
    info "RELATED: running $N of $TOTAL test files, skipping $((TOTAL - N)) ($WHY). GitHub runs the full suite."
    run_unit
    if [ "$N" -gt 0 ]; then
      FILES=(); while IFS= read -r f; do [ -n "$f" ] && FILES+=("$f"); done <<< "$SEL"
      run_pw RELATED browsers --project=api --project=chromium --project=firefox "${FILES[@]}"
    fi
    [ "$fail" = 0 ] && ok "TESTS PASSED (related: $N of $TOTAL files on $TARGET)" || { echo "✖ TESTS FAILED (related on $TARGET). Report: $TESTS_SUBDIR/playwright-report" >&2; exit 1; }
    exit 0
  fi
fi

case "$SUITE" in
  unit)  run_unit ;;
  api)   run_pw API none --project=api ;;
  e2e)   run_pw E2E browsers --project=chromium --project=firefox ;;
  smoke) run_pw SMOKE browsers --project=api --project=chromium --grep @smoke ;;
  all)   run_unit; run_pw API none --project=api; run_pw E2E browsers --project=chromium --project=firefox ;;
esac

[ "$fail" = 0 ] && ok "TESTS PASSED ($SUITE on $TARGET)" || { echo "✖ TESTS FAILED ($SUITE on $TARGET). Report: $TESTS_SUBDIR/playwright-report" >&2; exit 1; }
