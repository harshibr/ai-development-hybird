#!/usr/bin/env bash
# Run the dev copy of the app so it can be opened in a browser and tested.
#   scripts/app.sh install | build | start | stop | restart | status | logs
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
PIDFILE="$RUN_DIR/app.pid"; LOGFILE="$LOG_DIR/app.log"
running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

# Fingerprint of everything an install depends on: the dependency manifests + lock files in the project, and the install command itself.
HASHFILE="$RUN_DIR/install.hash"
install_fingerprint() {
  { printf '%s\n' "${INSTALL_CMD:-}"
    ( cd "$CODE_DIR" && find . \( -name node_modules -o -name .git \) -prune -o -type f \( -name package.json -o -name package-lock.json -o -name yarn.lock -o -name pnpm-lock.yaml -o -name 'requirements*.txt' -o -name pyproject.toml -o -name poetry.lock -o -name Pipfile.lock -o -name go.mod -o -name go.sum -o -name pom.xml -o -name build.gradle -o -name Gemfile.lock -o -name composer.lock -o -name Cargo.lock \) -print \
        | LC_ALL=C sort | while read -r f; do printf '%s\n' "$f"; sha256sum "$f"; done )
  } | sha256sum | cut -d' ' -f1
}
# Every folder whose package.json declares dependencies must already have its node_modules (otherwise installing is not optional).
deps_present() {
  local f d
  while read -r f; do
    grep -qE '"(dev|peer|optional)?[dD]ependencies"' "$CODE_DIR/$f" || continue
    d="$(dirname "$f")"; [ -d "$CODE_DIR/$d/node_modules" ] || return 1
  done < <( cd "$CODE_DIR" && find . -name node_modules -prune -o -name package.json -print )
  return 0
}

# Make sure the app's port is usable BEFORE starting, and say who holds it if not.
# The main port moves to a free one when the settings do not fix it. Ports written inside START_CMD cannot be moved
# safely (other parts of the app point at them), so those are reported, not changed.
check_ports() {
  local p np
  rm -f "$RUN_DIR/app.port"
  if port_busy "$PORT"; then
    if [ -z "${BASE_URL_FIXED:-}" ] && [[ "$START_CMD" != *"$PORT"* ]]; then
      np="$(next_free_port "$PORT")" || die "Port $PORT is used by $(port_owner "$PORT"), and no free port was found nearby."
      warn "Port $PORT is used by $(port_owner "$PORT"). Using free port $np instead."
      PORT="$np"; BASE_URL="http://127.0.0.1:$np"; echo "$np" > "$RUN_DIR/app.port"
    else
      die "Port $PORT is used by $(port_owner "$PORT"). This project's settings fix that port (BASE_URL / START_CMD), so it cannot be moved automatically. Stop that program, or change the port in $PROJECT_ENV_FILE."
    fi
  fi
  for p in $(printf '%s' "${START_CMD:-}" | grep -oE '(--port[= ]|PORT=|:)[0-9]{4,5}' | grep -oE '[0-9]+$' | sort -u); do
    [ "$p" = "$PORT" ] && continue
    port_busy "$p" && warn "Port $p (used by START_CMD) is already in use by $(port_owner "$p"). If the app fails to start, that is why."
  done
  return 0
}
# After a failed start: name whoever holds the ports the log complains about.
explain_port_clash() {
  local p
  for p in $(grep -iE 'EADDRINUSE|address already in use' "$LOGFILE" 2>/dev/null | grep -oE ':[0-9]{4,5}' | tr -d ':' | sort -u); do
    warn "Port $p is already in use by $(port_owner "$p")"
  done
}

case "${1:-status}" in
  install)
    # HYBRID: Node packages are found and installed automatically (every nested package, right package manager, workspaces once).
    # INSTALL_CMD is then only run for what Node tooling cannot cover (pip, bundle, go ...), or when INSTALL_MODE=command.
    if [ "${INSTALL_MODE:-auto}" != command ] && [ -f "$ROOT/scripts/aidev-deps.js" ] && command -v node >/dev/null 2>&1; then
      PLAN_N="$(node "$ROOT/scripts/aidev-deps.js" plan "$CODE_DIR" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).installs.length)}catch(e){console.log(0)}})')"
      if [ "${PLAN_N:-0}" -gt 0 ]; then
        info "Installing dependencies (auto-detected, $PLAN_N package folder(s))"
        DEPS_FLAG="--force"; [ "${2:-}" = "--if-changed" ] && [ "${INSTALL_ALWAYS:-0}" != 1 ] && DEPS_FLAG=""
        node "$ROOT/scripts/aidev-deps.js" install "$CODE_DIR" $DEPS_FLAG --run-dir "$RUN_DIR" || exit 1
        if [ -n "${INSTALL_CMD:-}" ] && printf '%s' "$INSTALL_CMD" | grep -qE '(^|[ ;&|])(pip3?|poetry|pipenv|bundle|composer|cargo|go|mvn|gradle|dotnet|mix|uv)( |$)'; then
          info "Installing (non-Node part): $INSTALL_CMD"; (cd "$CODE_DIR" && bash -c "$INSTALL_CMD") || exit 1
        fi
        exit 0
      fi
    fi
    [ -n "${INSTALL_CMD:-}" ] || { warn "no INSTALL_CMD for this project"; exit 0; }
    # "install --if-changed" (used by start): skip when no dependency file changed since the last good install.
    # INSTALL_ALWAYS=1 (in config/projects/<project>.env) turns the skipping off, for projects whose install command does more than fetch packages.
    if [ "${2:-}" = "--if-changed" ] && [ "${INSTALL_ALWAYS:-0}" != 1 ]; then
      if [ -f "$HASHFILE" ] && [ "$(cat "$HASHFILE")" = "$(install_fingerprint)" ] && deps_present; then
        ok "Dependencies unchanged since the last install, skipping install (force it: scripts/app.sh install)"; exit 0
      fi
    fi
    info "Installing: $INSTALL_CMD"
    if (cd "$CODE_DIR" && bash -c "$INSTALL_CMD"); then install_fingerprint > "$HASHFILE"; else rm -f "$HASHFILE"; exit 1; fi ;;
  build)
    [ -n "${BUILD_CMD:-}" ] || { warn "no BUILD_CMD for this project"; exit 0; }
    info "Building: $BUILD_CMD"; (cd "$CODE_DIR" && bash -c "$BUILD_CMD") ;;
  start)
    running && { ok "already running at $BASE_URL"; exit 0; }
    [ -n "${START_CMD:-}" ] || die "no START_CMD for this project. Set it in config/project.env"
    check_ports
    "$0" install --if-changed && "$0" build || die "install/build failed"
    info "Starting: $START_CMD (port $PORT)"
    (cd "$CODE_DIR" && PORT="$PORT" exec setsid bash -c "$START_CMD") >"$LOGFILE" 2>&1 </dev/null &
    echo $! >"$PIDFILE"; disown
    if wait_for_http "$BASE_URL${HEALTH_PATH}" 90; then ok "App is up: $BASE_URL"
    else warn "App did not answer on $BASE_URL${HEALTH_PATH} within 90s. See: scripts/app.sh logs"; explain_port_clash; exit 1; fi ;;
  stop)
    if running; then pid="$(cat "$PIDFILE")"; kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null; rm -f "$PIDFILE" "$RUN_DIR/app.port"; ok "stopped"
    else rm -f "$PIDFILE" "$RUN_DIR/app.port"; ok "not running"; fi
    # HYBRID: a database started inside START_CMD daemonizes out of the app's process group; stop the one in THIS runtime folder
    [ -n "${AIDEV_DB_DIR:-}" ] && aidev_stop_db "$AIDEV_DB_DIR" ;;
  restart) "$0" stop; "$0" start ;;
  status) running && ok "running -> $BASE_URL" || warn "not running" ;;
  logs) tail -n 100 -f "$LOGFILE" ;;
  *) die "usage: scripts/app.sh install|build|start|stop|restart|status|logs" ;;
esac
