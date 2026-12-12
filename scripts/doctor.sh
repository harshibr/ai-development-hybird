#!/usr/bin/env bash
# Health check for this development server and the loaded project. It only READS: it changes nothing, pushes nothing.
#   scripts/doctor.sh [--offline]        --offline skips everything that asks GitHub
# Every line is  ✔ fine,  ! worth fixing,  ✖ will block you. Each problem comes with the fix on the next line.
# Exit code: 1 when something blocks you (✖), otherwise 0.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
OFFLINE=0; [ "${1:-}" = "--offline" ] && OFFLINE=1

N_OK=0; N_SOFT=0; N_FAIL=0
section() { printf '\n\033[1m%s\033[0m\n' "$1"; }
good() { printf '  \033[1;32m✔\033[0m %s\n' "$1"; N_OK=$((N_OK + 1)); }
note() { printf '  \033[2m·\033[0m %s\n' "$1"; }
soft() { printf '  \033[1;33m!\033[0m %s\n      fix: %s\n' "$1" "$2"; N_SOFT=$((N_SOFT + 1)); }
fail() { printf '  \033[1;31m✖\033[0m %s\n      fix: %s\n' "$1" "$2"; N_FAIL=$((N_FAIL + 1)); }

# ------------------------------------------------------------------ tools
section "Tools on this computer"
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }   # ver_ge <have> <need>
for t in git curl python3 bash; do
  if command -v "$t" >/dev/null 2>&1; then good "$t"; else fail "$t is not installed" "sudo apt install $t"; fi
done
if command -v git >/dev/null 2>&1; then gv="$(git --version | awk '{print $3}')"; ver_ge "$gv" 2.31 || fail "git $gv is too old (the release guard needs 2.31 or newer)" "sudo apt install git  (or https://git-scm.com)"; fi
if command -v python3 >/dev/null 2>&1; then pv="$(python3 -c 'import sys;print("%d.%d"%sys.version_info[:2])')"; ver_ge "$pv" 3.9 || fail "python3 $pv is too old (3.9 or newer is needed)" "sudo apt install python3"; fi
if command -v node >/dev/null 2>&1; then
  nv="$(node -v)"; major="${nv#v}"; major="${major%%.*}"
  want=22; { [ -z "${CI_RUNTIME:-}" ] || [ "$CI_RUNTIME" = node ]; } && [ -n "${CI_RUNTIME_VERSION:-}" ] && want="${CI_RUNTIME_VERSION%%.*}"
  if [ "$major" -lt 20 ]; then fail "Node $nv is not supported (Playwright and the platform need Node 20 or newer; 22 is recommended)" "nvm install 22 && nvm alias default 22   (https://github.com/nvm-sh/nvm)"
  elif [ "$major" != "$want" ]; then soft "Node $nv here, but GitHub's tests use Node $want (\"works here, fails there\" is possible)" "nvm install $want && nvm alias default $want"
  else good "node $nv (same major version as GitHub's tests)"; fi
else fail "node is not installed" "install Node 22: https://github.com/nvm-sh/nvm  then  nvm install 22 && nvm alias default 22"; fi
if command -v npm >/dev/null 2>&1; then good "npm"; else fail "npm is not installed" "it comes with Node: nvm install 22"; fi
if command -v claude >/dev/null 2>&1; then
  cv="$(claude --version 2>/dev/null | awk '{print $1}')"
  if [ -n "$cv" ] && ver_ge "$cv" 2.1; then good "claude $cv (the AI developer; the hybrid plugin was tested with 2.1.160)"; else fail "claude ${cv:-?} is too old or unreadable (plugins and hooks need Claude Code 2.1 or newer)" "npm install -g @anthropic-ai/claude-code"; fi
else fail "claude (Claude Code) is not installed" "npm install -g @anthropic-ai/claude-code"; fi
if command -v gh >/dev/null 2>&1; then good "gh (GitHub CLI)"; else soft "gh (GitHub CLI) is not installed: pushing and reading GitHub's test results will not work" "https://cli.github.com  (Ubuntu: sudo apt install gh)"; fi
if command -v docker >/dev/null 2>&1; then good "docker"; else note "docker not installed (only needed by projects that start databases in containers)"; fi
if command -v ss >/dev/null 2>&1; then good "ss (port checks)"; else soft "ss is not installed: port checks are less exact" "sudo apt install iproute2"; fi

# ------------------------------------------------------------------ hybrid platform
section "Hybrid platform (plugin, hooks, permissions)"
if [ -f "$ROOT/plugin/aidev/.claude-plugin/plugin.json" ]; then
  if command -v claude >/dev/null 2>&1 && claude plugin validate "$ROOT/plugin/aidev" >/dev/null 2>&1; then good "aidev plugin is valid"; else fail "the aidev plugin did not validate" "claude plugin validate plugin/aidev"; fi
else fail "plugin/aidev is missing" "re-clone the platform repository"; fi
if command -v node >/dev/null 2>&1; then
  if node "$ROOT/scripts/aidev.js" selftest >/dev/null 2>&1; then good "enforcement hook works (it denies git push)"; else fail "the enforcement hook self-test failed" "node scripts/aidev.js selftest"; fi
fi
if [ -f "$ROOT/.claude/settings.json" ]; then good ".claude/settings.json (project permissions and hooks)"; else fail ".claude/settings.json is missing" "re-clone the platform repository"; fi
# HYBRID: database tools (only needed when a project starts a database). They may be installed but not on PATH: the platform finds them.
_tools="$(bash "$ROOT/scripts/tools.sh" report 2>/dev/null)"
for _t in initdb pg_ctl mongod; do
  _p="$(printf '%s\n' "$_tools" | sed -n "s/^$_t=//p")"
  if [ -n "$_p" ] && [ "$_p" != MISSING ]; then good "$_t found: $_p"; else soft "$_t not found (only needed for projects that start that database)" "install it, or set AIDEV_PG_BIN / AIDEV_MONGO_BIN (a folder) in .env or the project env file"; fi
done
nx=0; for f in "$ROOT"/scripts/*.sh "$ROOT"/scripts/aidev*.js; do [ -x "$f" ] || nx=$((nx + 1)); done
if [ "$nx" = 0 ]; then good "scripts are executable"; else soft "$nx script(s) are not executable" "scripts/setup.sh  (it fixes the permissions)"; fi
if [ -d "$HOME/.cache/ms-playwright" ]; then good "Playwright browsers are downloaded"; else note "Playwright browsers download on the first test run. On a fresh Ubuntu, once: sudo npx playwright install-deps   (system libraries for Chromium and Firefox)"; fi

# ------------------------------------------------------------------ logins
section "Logins"
if command -v claude >/dev/null 2>&1; then
  if claude auth status >/dev/null 2>&1; then good "Claude: logged in"; else fail "Claude: not logged in" "run 'claude' once and type /login"; fi
fi
GH_OK=0
if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then good "GitHub: logged in"; GH_OK=1; else soft "GitHub: not logged in" "gh auth login"; fi
fi

# ------------------------------------------------------------------ .env
section "Your .env (secrets and test logins)"
if [ ! -f "$ROOT/.env" ]; then
  fail ".env does not exist" "cp .env.example .env   (every value in it is explained inside the file)"
elif [ ! -f "$ROOT/.env.example" ]; then
  note ".env.example is missing, so the values cannot be listed"
else
  while read -r k tag; do
    v="${!k:-}"
    if [ -n "$v" ]; then good "$k is set"
    elif [ "$tag" = required ]; then fail "$k is empty (required)" "open .env and set $k (the file says where the value comes from)"
    else note "$k is empty (optional: fine if your tests pass without it)"; fi
  done < <(awk '/^#.*\[required\]/{t="required"} /^#.*\[optional\]/{t="optional"} /^[A-Za-z_][A-Za-z0-9_]*=/{k=$0; sub(/=.*/,"",k); print k, (t==""?"optional":t); t=""}' "$ROOT/.env.example")
fi

# ------------------------------------------------------------------ project
section "Loaded project"
if [ ! -d "$CODE_DIR/.git" ]; then
  note "no project is loaded yet"
  note "next: scripts/start.sh https://github.com/OWNER/REPO.git"
else
  origin="$(git -C "$CODE_DIR" remote get-url origin 2>/dev/null)"
  good "$(basename "${origin%.git}") on branch $(git -C "$CODE_DIR" rev-parse --abbrev-ref HEAD)"
  if [ -f "$ROOT/config/generated.env" ]; then good "onboarding done (Claude worked out how to run it)"
  else soft "onboarding has not been done for this project" "scripts/onboard.sh --force"; fi
  if [ -n "${START_CMD:-}" ]; then good "start command is set"; else fail "no START_CMD: the app cannot be started" "scripts/onboard.sh --force   (or set START_CMD in $PROJECT_ENV_FILE)"; fi
  if [ -f "$TEST_DIR/playwright.config.js" ]; then good "test harness is in $TESTS_SUBDIR/"; else fail "the test harness is missing from $TESTS_SUBDIR/" "scripts/update-project.sh"; fi
  if [ -f "$CODE_DIR/.github/workflows/pipeline.yml" ]; then good "GitHub pipeline exists"
  elif ls "$CODE_DIR"/.github/workflows/*.y*ml >/dev/null 2>&1; then note "the project has its own GitHub workflows (left untouched)"
  else soft "there is no GitHub pipeline yet" "scripts/seed-pipeline.sh"; fi
  if [ -f "$CODE_DIR/CLAUDE.local.md" ]; then
    if cmp -s "$ROOT/docs/project-rules.md" "$CODE_DIR/CLAUDE.local.md"; then good "Claude's rules are up to date"
    else soft "Claude's rules in the project differ from docs/project-rules.md" "scripts/update-project.sh"; fi
  else soft "Claude's rules file (CLAUDE.local.md) is missing from the project" "scripts/update-project.sh"; fi
  # the project's own env files (they are the project's business: onboarding usually passes the values inline in START_CMD)
  while read -r ex; do
    [ -n "$ex" ] || continue
    if [ -f "$(dirname "$ex")/.env" ]; then good "${ex#"$CODE_DIR"/} has its .env"
    else note "${ex#"$CODE_DIR"/} has no .env next to it (only needed if the app fails without it: cp it to .env and fill it in)"; fi
  done < <(find "$CODE_DIR" -maxdepth 3 -name .env.example -not -path '*/node_modules/*' 2>/dev/null)

  # ---------------------------------------------------------------- ports
  section "Ports"
  APP_UP=0; [ -f "$RUN_DIR/app.pid" ] && kill -0 "$(cat "$RUN_DIR/app.pid")" 2>/dev/null && APP_UP=1
  if [ "$APP_UP" = 1 ]; then good "the app is running at $BASE_URL"
  elif port_busy "$PORT"; then
    if [ -z "$BASE_URL_FIXED" ] && [[ "${START_CMD:-}" != *"$PORT"* ]]; then note "port $PORT is used by $(port_owner "$PORT"): the app will pick a free port by itself"
    else fail "port $PORT is used by $(port_owner "$PORT"), and this project's settings fix that port" "stop that program, or change the port in $PROJECT_ENV_FILE"; fi
  else good "port $PORT is free"; fi
  if [ "$APP_UP" = 0 ]; then
    for p in $(printf '%s' "${START_CMD:-}" | grep -oE '(--port[= ]|PORT=|:)[0-9]{4,5}' | grep -oE '[0-9]+$' | sort -u); do
      [ "$p" = "$PORT" ] && continue
      if port_busy "$p"; then soft "port $p (used inside START_CMD) is used by $(port_owner "$p")" "stop that program, or the app may fail to start"; fi
    done
  fi

  # ---------------------------------------------------------------- github
  if [ "$OFFLINE" = 1 ]; then section "GitHub"; note "skipped (--offline)"
  elif [ "$GH_OK" = 1 ]; then
    section "GitHub (repository settings and runner)"
    repo="$(cd "$CODE_DIR" && gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)"
    if [ -z "$repo" ]; then soft "cannot read this project's repository on GitHub" "check that your GitHub login can see it: gh repo view"
    else
      vars="$(gh variable list -R "$repo" 2>/dev/null)"
      for v in STAGING_URL LIVE_URL; do
        if printf '%s\n' "$vars" | awk -F'\t' -v n="$v" '$1==n{f=1} END{exit !f}'; then good "$v is set on GitHub"
        else soft "$v is not set on GitHub (the matching deploy/check step is skipped)" "scripts/connect-hosting.sh --staging <url> --live <url>"; fi
      done
      for s in ${CI_SECRETS:-}; do
        if gh secret list -R "$repo" 2>/dev/null | awk -v n="$s" '$1==n{f=1} END{exit !f}'; then good "secret $s exists"
        else soft "the pipeline needs the secret $s, which is not on GitHub" "gh secret set $s -R $repo"; fi
      done
      runner="$(printf '%s\n' "$vars" | awk -F'\t' '$1=="CI_RUNNER"{print $2}')"
      if [ "$runner" = self-hosted ]; then
        rl="$(gh api "repos/$repo/actions/runners" --jq '.runners[] | "\(.name)\t\(.status)\t\(.busy)"' 2>/dev/null)"
        if [ -z "$rl" ]; then fail "CI_RUNNER is 'self-hosted' but no runner is registered for $repo (or your login cannot see them)" "install one: START-HERE.md step 8, or stop using it: gh variable delete CI_RUNNER -R $repo && gh variable delete STAGING_RUNNER -R $repo"
        else
          while IFS=$'\t' read -r rn rs rb; do
            if [ "$rs" = online ]; then good "runner $rn is online ($([ "$rb" = true ] && echo busy || echo idle))"
            else fail "runner $rn is OFFLINE: GitHub's tests will wait forever" "on the server: cd <runner folder> && sudo ./svc.sh start   (see START-HERE.md step 8.6)"; fi
          done <<< "$rl"
        fi
      else note "no CI_RUNNER variable: GitHub's own machines run the tests"; fi
    fi
  else section "GitHub"; note "skipped (not logged in to GitHub)"; fi
fi

# ------------------------------------------------------------------ summary
printf '\n\033[1mResult:\033[0m %s fine, %s to look at, %s blocking\n' "$N_OK" "$N_SOFT" "$N_FAIL"
if [ "$N_FAIL" -gt 0 ]; then printf 'Fix the ✖ lines first, then run scripts/doctor.sh again.\n'; exit 1; fi
[ "$N_SOFT" -gt 0 ] && printf 'Nothing blocks you. The ! lines are worth fixing when you get to them.\n'
exit 0
