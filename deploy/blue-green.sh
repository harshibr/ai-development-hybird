#!/usr/bin/env bash
# Blue-green deployment on one server: two slots (blue/green). The new version starts in the idle slot,
# must pass its health check, and only then does traffic switch. Rollback = switch back (old slot stays running).
#   deploy/blue-green.sh deploy [git-ref] | rollback | status
# Point your reverse proxy (nginx/caddy) at the port in deploy/releases/active.port. Blue = PORT, green = PORT+1.
# A backup is taken before every switch. Database changes must be backward compatible.
source "$(dirname "${BASH_SOURCE[0]}")/../scripts/lib.sh"
require_project

REL="$ROOT/deploy/releases"; mkdir -p "$REL"
ACTIVE_FILE="$REL/active.slot"
active() { cat "$ACTIVE_FILE" 2>/dev/null || echo none; }
other()  { [ "$(active)" = blue ] && echo green || echo blue; }
slot_port() { [ "$1" = blue ] && echo "$PORT" || echo "$((PORT+1))"; }
stop_slot() { local p="$REL/$1.pid"; [ -f "$p" ] && { kill -- -"$(cat "$p")" 2>/dev/null || kill "$(cat "$p")" 2>/dev/null; rm -f "$p"; }; return 0; }

case "${1:-status}" in
  status) echo "active slot: $(active)" ;;
  deploy)
    REF="${2:-HEAD}"; NEW="$(other)"; NP="$(slot_port "$NEW")"; DIR="$REL/$NEW"
    [ -n "${START_CMD:-}" ] || die "START_CMD is not set"
    info "Deploying $REF to idle slot '$NEW' (port $NP)"
    stop_slot "$NEW"
    [ -d "$DIR" ] && mv "$DIR" "$REL/$NEW.old.$(date +%s)"
    mkdir -p "$DIR"
    git -C "$CODE_DIR" archive "$REF" | tar -x -C "$DIR"
    [ -n "${INSTALL_CMD:-}" ] && { (cd "$DIR" && bash -c "$INSTALL_CMD") || die "install failed"; }
    [ -n "${BUILD_CMD:-}" ]   && { (cd "$DIR" && bash -c "$BUILD_CMD") || die "build failed"; }
    (cd "$DIR" && PORT="$NP" exec setsid bash -c "$START_CMD") >"$LOG_DIR/slot-$NEW.log" 2>&1 </dev/null &
    echo $! >"$REL/$NEW.pid"; disown
    if ! wait_for_http "http://127.0.0.1:$NP${HEALTH_PATH}" 90; then
      stop_slot "$NEW"; die "Health check failed on $NEW. Traffic NOT switched. See logs/slot-$NEW.log"
    fi
    "$ROOT/scripts/backup.sh" >/dev/null 2>&1 || warn "backup skipped"
    OLD="$(active)"
    echo "$NEW" > "$ACTIVE_FILE"; echo "$NP" > "$REL/active.port"; echo "$OLD" > "$REL/previous.slot"
    ok "Switched traffic: $OLD -> $NEW (port $NP). Old slot keeps running for instant rollback." ;;
  rollback)
    PREV="$(cat "$REL/previous.slot" 2>/dev/null || echo none)"
    [ "$PREV" != none ] && [ -f "$REL/$PREV.pid" ] || die "No previous slot to roll back to"
    CUR="$(active)"; PP="$(slot_port "$PREV")"
    wait_for_http "http://127.0.0.1:$PP${HEALTH_PATH}" 10 || die "Previous slot ($PREV) is not healthy"
    echo "$PREV" > "$ACTIVE_FILE"; echo "$PP" > "$REL/active.port"; echo "$CUR" > "$REL/previous.slot"
    ok "Rolled back: $CUR -> $PREV (port $PP)" ;;
  *) die "usage: deploy/blue-green.sh deploy [ref] | rollback | status" ;;
esac
