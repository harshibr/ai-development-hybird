#!/usr/bin/env bash
# Run the dev copy of the app so it can be opened in a browser and tested.
#   scripts/app.sh install | build | start | stop | restart | status | logs
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
PIDFILE="$RUN_DIR/app.pid"; LOGFILE="$LOG_DIR/app.log"
running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "${1:-status}" in
  install)
    [ -n "${INSTALL_CMD:-}" ] || { warn "no INSTALL_CMD for this project"; exit 0; }
    info "Installing: $INSTALL_CMD"; (cd "$CODE_DIR" && bash -c "$INSTALL_CMD") ;;
  build)
    [ -n "${BUILD_CMD:-}" ] || { warn "no BUILD_CMD for this project"; exit 0; }
    info "Building: $BUILD_CMD"; (cd "$CODE_DIR" && bash -c "$BUILD_CMD") ;;
  start)
    running && { ok "already running at $BASE_URL"; exit 0; }
    [ -n "${START_CMD:-}" ] || die "no START_CMD for this project. Set it in config/project.env"
    "$0" install && "$0" build || die "install/build failed"
    info "Starting: $START_CMD (port $PORT)"
    (cd "$CODE_DIR" && PORT="$PORT" exec setsid bash -c "$START_CMD") >"$LOGFILE" 2>&1 </dev/null &
    echo $! >"$PIDFILE"; disown
    if wait_for_http "$BASE_URL${HEALTH_PATH}" 90; then ok "App is up: $BASE_URL"
    else warn "App did not answer on $BASE_URL${HEALTH_PATH} within 90s. See: scripts/app.sh logs"; exit 1; fi ;;
  stop)
    if running; then pid="$(cat "$PIDFILE")"; kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null; rm -f "$PIDFILE"; ok "stopped"
    else rm -f "$PIDFILE"; ok "not running"; fi ;;
  restart) "$0" stop; "$0" start ;;
  status) running && ok "running -> $BASE_URL" || warn "not running" ;;
  logs) tail -n 100 -f "$LOGFILE" ;;
  *) die "usage: scripts/app.sh install|build|start|stop|restart|status|logs" ;;
esac
