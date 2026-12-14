#!/usr/bin/env bash
# Shared helpers. Source from every script:  source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# HYBRID: a development task (scripts/aidev.js) runs every script against its own git worktree and its own runtime folders by
# exporting AIDEV_CODE_DIR / AIDEV_RUN_DIR / AIDEV_LOG_DIR. Without them nothing changes: the original single-workspace behaviour.
CODE_DIR="${AIDEV_CODE_DIR:-$ROOT/workspace/code}"
RUN_DIR="${AIDEV_RUN_DIR:-$ROOT/.run}"
LOG_DIR="${AIDEV_LOG_DIR:-$ROOT/logs}"
mkdir -p "$RUN_DIR" "$LOG_DIR" "$ROOT/workspace" "$ROOT/backups"

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✖\033[0m %s\n' "$*" >&2; exit 1; }

# Read KEY=VALUE lines WITHOUT executing them (a config file can never run commands).
# Values may be wrapped in '...' or "..."; empty values are ignored (= "not set"). Usage: load_env_file <file> [export]
load_env_file() {
  local f="$1" exp="${2:-}" line k v
  [ -f "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"; line="${line#export }"
    case "$line" in ''|\#*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # HYBRID: a settings file must never replace the user's own environment (a PATH= line used to wipe the real PATH).
    # To add folders use EXTRA_PATH=/a:/b (appended, never replaces). AIDEV_PG_BIN / AIDEV_MONGO_BIN point at database tools.
    case "$k" in PATH|HOME|SHELL|USER|IFS|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|CDPATH|LD_*|DYLD_*|NODE_OPTIONS|NODE_PATH|NPM_CONFIG_*)
      printf '\033[1;33m!\033[0m %s: "%s=" is ignored (settings cannot replace the environment); use EXTRA_PATH=/folder1:/folder2 to add to PATH\n' "$f" "$k" >&2; continue ;; esac
    if [[ "$v" =~ ^\'(.*)\'$ ]]; then v="${BASH_REMATCH[1]}"; elif [[ "$v" =~ ^\"(.*)\"$ ]]; then v="${BASH_REMATCH[1]}"; fi
    [ -n "$v" ] || continue
    printf -v "$k" '%s' "$v"
    [ -n "$exp" ] && export "$k"
  done < "$f"
  return 0
}

# Precedence (later wins):  config/generated.env (written by Claude's onboarding)
#   < config/project.env (your manual overrides) < config/active.env (repo + branch) < .env (secrets) < real environment
CONFIG_KEYS="EXTRA_PATH API_HEALTH_PATH REPO_URL BRANCH INSTALL_CMD BUILD_CMD START_CMD UNIT_TEST_CMD PORT HEALTH_PATH BASE_URL STAGING_URL LIVE_URL STAGING_API_URL LIVE_API_URL TESTS_SUBDIR SHIP_TARGET STAGING_BRANCH UPLOADS_DIR DB_DUMP_CMD BACKUP_KEEP CI_RUNTIME CI_RUNTIME_VERSION CI_SERVICES CI_APT CI_SECRETS CI_ENV TEST_DATA_CLEAN_CMD"
declare -A _ORIG
for _k in $CONFIG_KEYS; do [ -n "${!_k+x}" ] && _ORIG[$_k]="${!_k}"; done
load_env_file "$ROOT/config/generated.env"
load_env_file "$ROOT/config/project.env"
# Overrides that belong to ONE project live in config/projects/<key>.env (key = owner-repo of the loaded project), so they can never
# leak into the next project. config/project.env above is only for settings shared by all projects.
project_key() {
  local u k n; local -a p
  u="$(sed -n 's/^REPO_URL=//p' "$ROOT/config/active.env" 2>/dev/null | head -1)"
  u="${u//\'/}"; u="${u//\"/}"; u="${u%/}"; u="${u%.git}"
  IFS='/:' read -ra p <<< "$u"
  n=${#p[@]}
  if [ "$n" -ge 2 ]; then k="${p[n-2]}-${p[n-1]}"; else k="${p[0]:-}"; fi
  printf '%s' "${k//[^A-Za-z0-9._-]/_}"
}
PROJECT_KEY="$(project_key)"
PROJECT_ENV_FILE="config/projects/${PROJECT_KEY:-<project>}.env"
[ -n "$PROJECT_KEY" ] && load_env_file "$ROOT/$PROJECT_ENV_FILE"
load_env_file "$ROOT/config/active.env"
[ -n "${AIDEV_NO_DOTENV:-}" ] || load_env_file "$ROOT/.env" export   # HYBRID: tasks never load real secrets; aidev exports synthetic values instead
for _k in "${!_ORIG[@]}"; do printf -v "$_k" '%s' "${_ORIG[$_k]}"; done

# HYBRID: find PostgreSQL / MongoDB tools that are installed but not on PATH. Only APPENDS folders; PATH is never replaced.
source "$(dirname "${BASH_SOURCE[0]}")/tools.sh"
aidev_extend_path

PORT="${PORT:-3000}"; CONFIG_PORT="$PORT"
# If BASE_URL is set in the settings, the port is fixed. Otherwise scripts/app.sh may have moved the app to a free port
# (it records that in .run/app.port while the app runs), and every script follows it.
BASE_URL_FIXED=""; [ -n "${BASE_URL:-}" ] && BASE_URL_FIXED=1
if [ -z "$BASE_URL_FIXED" ] && [ -f "$RUN_DIR/app.port" ] && [ -f "$RUN_DIR/app.pid" ] && kill -0 "$(cat "$RUN_DIR/app.pid")" 2>/dev/null; then
  PORT="$(cat "$RUN_DIR/app.port")"
fi
HEALTH_PATH="${HEALTH_PATH:-/}"
BASE_URL="${BASE_URL:-http://127.0.0.1:$PORT}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"
SHIP_TARGET="${SHIP_TARGET:-staging}"
STAGING_BRANCH="${STAGING_BRANCH:-staging}"
TESTS_SUBDIR="${TESTS_SUBDIR:-tests}"
# Tests live INSIDE the project so they are committed and pushed with the code.
TEST_DIR="$CODE_DIR/$TESTS_SUBDIR"

# Fallback guesses for anything onboarding/overrides left empty.
if [ -d "$CODE_DIR" ]; then
  if [ -f "$CODE_DIR/package.json" ]; then
    INSTALL_CMD="${INSTALL_CMD:-npm ci || npm install}"
    BUILD_CMD="${BUILD_CMD:-npm run build --if-present}"
    START_CMD="${START_CMD:-npm start}"
    UNIT_TEST_CMD="${UNIT_TEST_CMD:-npm test --if-present}"
  elif [ -f "$CODE_DIR/requirements.txt" ] || [ -f "$CODE_DIR/pyproject.toml" ]; then
    INSTALL_CMD="${INSTALL_CMD:-pip install -r requirements.txt}"
    START_CMD="${START_CMD:-python3 app.py}"
    UNIT_TEST_CMD="${UNIT_TEST_CMD:-python3 -m pytest}"
  elif [ -f "$CODE_DIR/go.mod" ]; then
    BUILD_CMD="${BUILD_CMD:-go build ./...}"
    START_CMD="${START_CMD:-go run .}"
    UNIT_TEST_CMD="${UNIT_TEST_CMD:-go test ./...}"
  elif [ -f "$CODE_DIR/pom.xml" ]; then
    BUILD_CMD="${BUILD_CMD:-mvn -q package -DskipTests}"
    UNIT_TEST_CMD="${UNIT_TEST_CMD:-mvn -q test}"
  fi
fi

require_project() {
  [ -e "$CODE_DIR/.git" ] || die "No project loaded in workspace/code. Run: scripts/load-project.sh <repo-url>"
}

target_url() { # dev | staging | live
  case "${1:-dev}" in
    dev)     echo "$BASE_URL" ;;
    staging) [ -n "${STAGING_URL:-}" ] || die "STAGING_URL is not set (config/project.env)"; echo "$STAGING_URL" ;;
    live)    [ -n "${LIVE_URL:-}" ] || die "LIVE_URL is not set (config/project.env)"; echo "$LIVE_URL" ;;
    *) die "unknown target '$1' (dev|staging|live)" ;;
  esac
}

port_busy() { # port -> 0 when something is listening on it
  if command -v ss >/dev/null 2>&1; then [ -n "$(ss -ltnH "sport = :$1" 2>/dev/null)" ]
  else (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; fi
}
port_owner() { # port -> "node (pid 123, running in /some/folder)"
  local info name pid cwd
  info="$(ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)",pid=\([0-9]*\).*/\1 \2/p' | head -1)"
  if [ -z "$info" ]; then echo "another program (its name is not visible to this user)"; return; fi
  name="${info% *}"; pid="${info#* }"; cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null)"
  echo "$name (pid $pid${cwd:+, running in $cwd})"
}
next_free_port() { # port -> the first free port above it (tries 50)
  local p="$1" i
  for i in $(seq 1 50); do p=$((p + 1)); port_busy "$p" || { echo "$p"; return 0; }; done
  return 1
}

wait_for_http() { # url [seconds]
  local url="$1" n="${2:-60}"
  for _ in $(seq 1 "$n"); do
    curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null && return 0
    sleep 1
  done
  return 1
}
