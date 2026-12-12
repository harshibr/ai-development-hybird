#!/usr/bin/env bash
# Run test cases. They live in the project (workspace/code/tests) and are pushed with it.
#   scripts/run-tests.sh [unit|api|e2e|smoke|all|related|focus <word>] [--scope module,..] [--target dev|staging|live] [--url https://...] [--api-url https://...] [--headed]
#   related  (dev only) the fast loop: tests of what really changed in git + related modules (tests/modules.json); unknown/shared => all
#            needs --scope <module> (or any): the part of the app the task belongs to. It is recorded; the gate checks it.
#   focus X  (dev only) only test files whose path contains X
#   unit   the project's own unit tests (UNIT_TEST_CMD)
#   api    API tests (Playwright request client)
#   e2e    browser tests. Local (dev) runs use LOCAL_BROWSERS (default: chromium only = the fast loop). Staging/live runs and
#          GitHub's pipeline use every browser (REMOTE_BROWSERS, default: chromium firefox). To run both locally put
#          LOCAL_BROWSERS="chromium firefox" in config/projects/<project>.env
#   smoke  read-only browser tests tagged @smoke (the only suite allowed against live)
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project

SUITE="all"; TARGET="dev"; HEADED=""; URL_OVERRIDE=""; API_OVERRIDE=""; FOCUS=""; SCOPE=""; JSON_OUT=""; FILES_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    unit|api|e2e|smoke|all|related) SUITE="$1"; shift ;;
    focus) SUITE=focus; FOCUS="${2:-}"; [ -n "$FOCUS" ] || die "usage: scripts/run-tests.sh focus <word or test file name>"; shift 2 ;;
    --scope) SCOPE="$2"; shift 2 ;;
    --json) JSON_OUT="${2:-}"; [ -n "$JSON_OUT" ] || die "--json needs a file path"; shift 2 ;;   # HYBRID: also write a machine-readable result (the human output is unchanged)
    --files) FILES_ARG="${2:-}"; [ -n "$FILES_ARG" ] || die "--files needs a comma-separated list of test files (relative to $TESTS_SUBDIR/)"; shift 2 ;;  # HYBRID: with 'focus': exactly these files
    --target) TARGET="$2"; shift 2 ;;
    --url) URL_OVERRIDE="$2"; shift 2 ;;
    --api-url) API_OVERRIDE="$2"; shift 2 ;;
    --headed) HEADED="--headed"; shift ;;
    *) die "usage: scripts/run-tests.sh [unit|api|e2e|smoke|all|related|focus <word>] [--scope module,...] [--target dev|staging|live] [--url https://...] [--api-url https://...] [--headed]" ;;
  esac
done
[ -z "$FILES_ARG" ] || [ "$SUITE" = focus ] || die "--files only works with the 'focus' suite"
[ "$TARGET" = live ] && [ "$SUITE" != smoke ] && die "On live only the read-only 'smoke' suite is allowed"
{ [ "$SUITE" = related ] || [ "$SUITE" = focus ]; } && [ "$TARGET" != dev ] && die "'$SUITE' is for local development only. Staging and live always run the full suite (all or smoke)"
if [ -n "$URL_OVERRIDE" ]; then [ "$TARGET" != dev ] || die "--url needs --target staging or --target live (live runs read-only smoke tests only)"; URL="$URL_OVERRIDE"; else URL="$(target_url "$TARGET")"; fi; fail=0
# API on a different address than the page (e.g. page on Vercel, API on Render): STAGING_API_URL / LIVE_API_URL or --api-url
API_URL_USE="$API_OVERRIDE"
if [ -z "$API_URL_USE" ]; then case "$TARGET" in staging) API_URL_USE="${STAGING_API_URL:-}" ;; live) API_URL_USE="${LIVE_API_URL:-}" ;; esac; fi

# HYBRID: inside a task the API can live on its own port (aidev sets API_URL = http://127.0.0.1:$AIDEV_BACKEND_PORT)
[ -z "$API_URL_USE" ] && [ "$TARGET" = dev ] && API_URL_USE="${API_URL:-}"

# Which browsers: the fast local loop uses one (LOCAL_BROWSERS, default chromium); the real-site targets use all (REMOTE_BROWSERS).
if [ "$TARGET" = dev ]; then BROWSERS="${LOCAL_BROWSERS:-chromium}"; else BROWSERS="${REMOTE_BROWSERS:-chromium firefox}"; fi
BPROJ=(); for b in $BROWSERS; do BPROJ+=("--project=$b"); done

# SESSION GUARD. Counts failed local runs in a row (a pass resets it; 'focus' runs do not count). When the count reaches
# AIDEV_MAX_FAILED_LAPS (default 3) the output tells the agent to STOP and report instead of trying again for hours.
# A streak older than AIDEV_LAP_WINDOW_MIN minutes (default 120) is forgotten, so yesterday's failures do not carry over.
STREAK="$RUN_DIR/fail-streak"
record_result() { # pass|fail
  [ "$TARGET" = dev ] && [ "$SUITE" != focus ] || return 0
  local n=0 t=0 now; now="$(date +%s)"
  [ -f "$STREAK" ] && read -r n t < "$STREAK"
  [ $((now - ${t:-0})) -gt $(( ${AIDEV_LAP_WINDOW_MIN:-120} * 60 )) ] && n=0
  if [ "$1" = pass ]; then rm -f "$STREAK"; return 0; fi
  n=$(( ${n:-0} + 1 )); printf '%s %s\n' "$n" "$now" > "$STREAK"
  if [ "$n" -ge "${AIDEV_MAX_FAILED_LAPS:-3}" ]; then
    printf '\n\033[31m✖ STOP: %s failed test runs in a row.\033[0m Do not try again. Stop now and report to the developer: what is failing, what you tried, and what you think the cause is. Wait for their answer.\n' "$n" >&2
  fi
}

# HYBRID: structured result. Every step appends one tab-separated line (name, command, exit code, status); the file is written on exit.
STEPS_TSV="$(mktemp)"; PWJSON_DIR=""
[ -n "$JSON_OUT" ] && PWJSON_DIR="$(mktemp -d)"
write_json() {
  [ -n "$JSON_OUT" ] || return 0
  node "$ROOT/scripts/aidev-results.js" suite "$STEPS_TSV" "$JSON_OUT" "$SUITE" "$TARGET" "${URL:-}" "${PWJSON_DIR:-}" 2>/dev/null || true
  rm -rf "$STEPS_TSV" "$PWJSON_DIR"
}
trap write_json EXIT
step() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" >> "$STEPS_TSV"; }

run_unit() {
  [ -n "${UNIT_TEST_CMD:-}" ] || { warn "no unit tests configured (UNIT_TEST_CMD)"; step unit "" "" not_applicable; return 0; }
  info "UNIT tests: $UNIT_TEST_CMD"
  local rc=0; (cd "$CODE_DIR" && bash -c "$UNIT_TEST_CMD") || rc=$?
  [ "$rc" = 0 ] && step unit "$UNIT_TEST_CMD" 0 passed || { step unit "$UNIT_TEST_CMD" "$rc" failed; fail=1; }
}

prepare_pw() {
  [ -f "$TEST_DIR/playwright.config.js" ] || die "No test harness in $TESTS_SUBDIR/. Re-run scripts/load-project.sh or copy templates/tests"
  [ -d "$TEST_DIR/node_modules" ] || { info "Installing test tooling"; (cd "$TEST_DIR" && npm install --no-audit --no-fund) || die "npm install failed in $TESTS_SUBDIR"; }
  # the marker records WHICH browsers are installed, so the install only runs when the list changes
  if [ "$1" = browsers ] && [ "$(cat "$RUN_DIR/browsers.ok" 2>/dev/null)" != "$BROWSERS" ]; then
    info "Installing Playwright browsers ($BROWSERS): only when the list changes"
    (cd "$TEST_DIR" && npx playwright install $BROWSERS) && printf '%s' "$BROWSERS" > "$RUN_DIR/browsers.ok" || die "browser install failed"
  fi
}

run_pw() { # label needs(browsers|none) playwright-args...
  local label="$1" needs="$2"; shift 2
  prepare_pw "$needs"
  info "$label tests against $URL"
  local rc=0 rep=() jf=""
  if [ -n "$PWJSON_DIR" ]; then jf="$PWJSON_DIR/pw-$label.json"; rep=(--reporter=list,json); fi
  (cd "$TEST_DIR" && PLAYWRIGHT_JSON_OUTPUT_NAME="$jf" BASE_URL="$URL" API_URL="$API_URL_USE" EXPECT_COMMIT="${EXPECT_COMMIT:-}" HEALTH_PATH="$HEALTH_PATH" npx playwright test $HEADED ${AIDEV_WORKERS:+--workers=$AIDEV_WORKERS} "${rep[@]}" "$@") || rc=$?
  [ "$rc" = 0 ] && step "pw-$label" "playwright test $*" 0 passed || { step "pw-$label" "playwright test $*" "$rc" failed; fail=1; }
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
    if alive; then
      [ -n "$BASE_URL_FIXED" ] && die "Something still answers on $URL after stopping the app: $(port_owner "$PORT"). If that is an old copy of this app, stop it, then run again. Testing it would test OLD code."
      info "Port $PORT is held by $(port_owner "$PORT"); the app will start on a free port instead."
    fi
    "$ROOT/scripts/app.sh" start || die "cannot start the app"
  fi
  # app.sh may have moved the app to a free port: test the app we just started
  if [ -z "$URL_OVERRIDE" ] && [ -z "$BASE_URL_FIXED" ]; then
    if [ -f "$RUN_DIR/app.port" ]; then URL="http://127.0.0.1:$(cat "$RUN_DIR/app.port")"; else URL="http://127.0.0.1:$CONFIG_PORT"; fi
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
    if [ -n "$FILES_ARG" ]; then
      SEL="$(printf '%s\n' "${FILES_ARG//,/$'\n'}" | while IFS= read -r f; do [ -f "$TEST_DIR/$f" ] && echo "$f" || echo "MISSING:$f"; done)"
      printf '%s\n' "$SEL" | grep -q '^MISSING:' && die "--files: not found in $TESTS_SUBDIR/: $(printf '%s\n' "$SEL" | sed -n 's/^MISSING://p' | tr '\n' ' ')"
      WHY="exactly the listed files"; MODE=sel
    else
      SEL="$(cd "$TEST_DIR" && find . -name '*.spec.js' -not -path './node_modules/*' | sed 's#^\./##' | grep -iF -- "$FOCUS" | sort)"
      [ -n "$SEL" ] || die "no test file matches '$FOCUS'"
      WHY="files matching '$FOCUS'"; MODE=sel
    fi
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
      run_pw RELATED browsers --project=api "${BPROJ[@]}" "${FILES[@]}"
    fi
    if [ "$fail" = 0 ]; then record_result pass; ok "TESTS PASSED (related: $N of $TOTAL files on $TARGET)"; exit 0
    else echo "✖ TESTS FAILED (related on $TARGET). Report: $TESTS_SUBDIR/playwright-report" >&2; record_result fail; exit 1; fi
  fi
fi

case "$SUITE" in
  unit)  run_unit ;;
  api)   run_pw API none --project=api ;;
  e2e)   run_pw E2E browsers "${BPROJ[@]}" ;;
  smoke) run_pw SMOKE browsers --project=api --project=chromium --grep @smoke ;;
  all)   run_unit; run_pw API none --project=api; run_pw E2E browsers "${BPROJ[@]}" ;;
esac

if [ "$fail" = 0 ]; then record_result pass; ok "TESTS PASSED ($SUITE on $TARGET)"
else echo "✖ TESTS FAILED ($SUITE on $TARGET). Report: $TESTS_SUBDIR/playwright-report" >&2; record_result fail; exit 1; fi
