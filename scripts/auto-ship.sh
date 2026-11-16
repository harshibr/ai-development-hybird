#!/usr/bin/env bash
# Claude Code "Stop" hook: when Claude finishes a task, run the whole gate and ship automatically.
#   gate fails  -> exit 2 with the report on stderr: Claude reads it, fixes the cause, stops again (max 3 rounds)
#   gate passes -> commit + push (scripts/ship.sh), GitHub CI/CD does the rest
# Only active in sessions started by scripts/dev.sh (AUTO_SHIP=1).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ "${AUTO_SHIP:-0}" = 1 ] || exit 0
cat >/dev/null            # hook input (JSON) is not needed
[ -d "$CODE_DIR/.git" ] || exit 0
[ -n "$(git -C "$CODE_DIR" status --porcelain)" ] || { rm -f "$RUN_DIR/autoship.rounds"; exit 0; }

MAX=3; N=$(( $(cat "$RUN_DIR/autoship.rounds" 2>/dev/null || echo 0) + 1 ))
if [ "$N" -gt "$MAX" ]; then
  rm -f "$RUN_DIR/autoship.rounds"
  echo "Auto-ship gave up after $MAX failed rounds. Changes are left uncommitted in workspace/code for the developer." >&2
  exit 0
fi
echo "$N" > "$RUN_DIR/autoship.rounds"

LOG="$LOG_DIR/auto-ship-$(date +%Y%m%d-%H%M%S).log"
{
  "$ROOT/scripts/test-integrity.sh" &&
  "$ROOT/scripts/security-check.sh" &&
  "$ROOT/scripts/run-tests.sh" all
} >"$LOG" 2>&1
if [ $? -ne 0 ]; then
  { echo "QUALITY GATE FAILED (round $N of $MAX). Fix the root cause in workspace/code, add or fix tests properly (never delete/skip/weaken tests), run scripts/run-tests.sh all yourself until it passes, then stop again."
    echo "----- last 60 lines of the report -----"; sed 's/\x1b\[[0-9;]*m//g' "$LOG" | tail -60; } >&2
  exit 2
fi

SUMMARY=$(git -C "$CODE_DIR" status --porcelain | awk '{print $2}' | head -3 | paste -sd, -)
"$ROOT/scripts/ship.sh" --skip-gate -m "AI: ${SUMMARY:-change}" >>"$LOG" 2>&1 \
  && { rm -f "$RUN_DIR/autoship.rounds"; echo "Shipped. CI/CD is running on GitHub." >&2; exit 0; } \
  || { { echo "Shipping failed:"; tail -15 "$LOG"; } >&2; exit 2; }
