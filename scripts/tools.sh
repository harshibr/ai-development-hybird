#!/usr/bin/env bash
# Find the database executables (PostgreSQL, MongoDB) without replacing the user's PATH.
#   source scripts/tools.sh      -> defines aidev_extend_path (called by lib.sh)
#   scripts/tools.sh report      -> one line per tool: "<tool>=<full path>" or "<tool>=MISSING"
#   scripts/tools.sh path        -> the folders that would be APPENDED to PATH
#
# Rules: an existing tool on PATH always wins. Folders are only APPENDED, so nothing the user already has is shadowed or lost.
# Explicit overrides: AIDEV_PG_BIN / AIDEV_MONGO_BIN (a folder), and EXTRA_PATH in a project env file (colon-separated folders).
# Search order inside each family: highest version first.
_aidev_family_dirs() { # pg | mongo -> candidate folders, one per line
  local d
  case "$1" in
    pg)
      [ -n "${AIDEV_PG_BIN:-}" ] && echo "$AIDEV_PG_BIN"
      for d in /usr/lib/postgresql/*/bin /usr/pgsql-*/bin /opt/postgresql*/bin /usr/local/pgsql*/bin /usr/local/opt/postgresql*/bin /opt/homebrew/opt/postgresql*/bin /opt/homebrew/Cellar/postgresql*/*/bin /snap/postgresql*/current/usr/lib/postgresql/*/bin "$HOME"/postgresql*/bin; do echo "$d"; done | sort -rV ;;
    mongo)
      [ -n "${AIDEV_MONGO_BIN:-}" ] && echo "$AIDEV_MONGO_BIN"
      for d in /usr/bin /usr/local/bin /opt/mongodb*/bin /usr/local/mongodb*/bin /opt/homebrew/opt/mongodb*/bin /usr/local/opt/mongodb*/bin "$HOME"/mongodb*/bin; do echo "$d"; done | sort -rV ;;
  esac
}
_aidev_tool_names() { case "$1" in pg) echo "initdb pg_ctl postgres createdb psql pg_isready" ;; mongo) echo "mongod mongosh" ;; esac; }

# the folder (of the candidates) that holds the family's key binary: initdb for pg, mongod for mongo
aidev_find_family_dir() {
  local fam="$1" key d; case "$fam" in pg) key=initdb ;; mongo) key=mongod ;; *) return 1 ;; esac
  while IFS= read -r d; do [ -n "$d" ] && [ -x "$d/$key" ] && { printf '%s\n' "$d"; return 0; }; done < <(_aidev_family_dirs "$fam")
  return 1
}

# Append the missing families' folders to PATH. Never reorders or removes anything.
aidev_extend_path() {
  local fam key d added="" e
  for fam in pg mongo; do
    case "$fam" in pg) key=initdb ;; mongo) key=mongod ;; esac
    command -v "$key" >/dev/null 2>&1 && continue
    d="$(aidev_find_family_dir "$fam")" || continue
    case ":$PATH:" in *":$d:"*) ;; *) PATH="$PATH:$d"; added="$added $d" ;; esac
  done
  if [ -n "${EXTRA_PATH:-}" ]; then
    IFS=: read -ra _ep <<< "$EXTRA_PATH"
    for e in "${_ep[@]}"; do [ -d "$e" ] || continue; case ":$PATH:" in *":$e:"*) ;; *) PATH="$PATH:$e"; added="$added $e" ;; esac; done
  fi
  export PATH; AIDEV_PATH_ADDED="${added# }"; export AIDEV_PATH_ADDED
}

# Stop the database that lives in ONE task runtime folder (never anything else): refuses any path that is not a runtime db folder.
aidev_stop_db() {
  local dir="$1" pid
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  case "$dir" in */.aidev/tasks/*/run/db|*/.aidev/tasks/*/run-baseline/db) ;; *) return 0 ;; esac
  if [ -f "$dir/postmaster.pid" ]; then
    command -v pg_ctl >/dev/null 2>&1 && pg_ctl -D "$dir" stop -m fast -s >/dev/null 2>&1
    pid="$(head -1 "$dir/postmaster.pid" 2>/dev/null)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; for _ in $(seq 1 80); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done; fi
  fi
  if [ -f "$dir/mongod.lock" ]; then
    pid="$(cat "$dir/mongod.lock" 2>/dev/null)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; for _ in $(seq 1 80); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done; fi
  fi
  return 0
}

aidev_tools_report() {
  local fam t p
  for fam in pg mongo; do
    for t in $(_aidev_tool_names "$fam"); do
      p="$(command -v "$t" 2>/dev/null)"
      if [ -z "$p" ]; then d="$(aidev_find_family_dir "$fam")" && [ -x "$d/$t" ] && p="$d/$t"; fi
      echo "$t=${p:-MISSING}"
    done
  done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-report}" in
    report) aidev_tools_report ;;
    path) aidev_extend_path; echo "${AIDEV_PATH_ADDED:-}" ;;
    stopdb) aidev_stop_db "${2:-}" ;;
    *) echo "usage: scripts/tools.sh report|path" >&2; exit 2 ;;
  esac
fi
