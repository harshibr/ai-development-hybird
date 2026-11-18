#!/usr/bin/env bash
# When GitHub's run is RED: find out why, in plain words, so Claude (or you) can fix the cause. It never pushes and never edits code.
#   scripts/repair.sh [--branch <name>] [--run <id>] [--watch] [--rerun]
#   (no option)  look at the newest finished run on the staging branch; if it failed, save its log and explain what kind of failure it is
#   --watch      wait until the newest run finishes (up to 20 min), then do the same: no need to sit on the GitHub page
#   --rerun      re-run only the failed jobs (right choice for hosting hiccups: cold start, deploy delay, network)
#   --branch/--run  look at another branch or a specific run
# Output: logs/ci-failure-<run>.txt (the failing steps' log). Then tell Claude: "fix the red run".
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
command -v gh >/dev/null && gh auth status >/dev/null 2>&1 || die "GitHub CLI is not logged in: run  gh auth login"
BR="$STAGING_BRANCH"; RUN=""; WATCH=0; RERUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BR="$2"; shift 2 ;; --run) RUN="$2"; shift 2 ;; --watch) WATCH=1; shift ;; --rerun) RERUN=1; shift ;;
    *) die "usage: scripts/repair.sh [--branch b] [--run id] [--watch] [--rerun]" ;;
  esac
done
cd "$CODE_DIR"
if [ -z "$RUN" ]; then
  RUN="$(gh run list --branch "$BR" --limit 1 --json databaseId -q '.[0].databaseId' 2>/dev/null)"
  [ -n "$RUN" ] || die "no GitHub runs found for branch '$BR'"
fi
status() { gh run view "$RUN" --json status,conclusion -q '"\(.status) \(.conclusion)"' 2>/dev/null; }
if [ "$WATCH" = 1 ]; then
  info "Waiting for GitHub run $RUN on '$BR' to finish (up to 20 minutes) ..."
  for _ in $(seq 1 120); do case "$(status)" in completed*) break ;; esac; sleep 10; done
fi
st="$(status)"; case "$st" in
  "completed success") ok "Run $RUN on '$BR' is GREEN. Nothing to repair."; exit 0 ;;
  completed*) ;;
  *) die "Run $RUN is still going ($st). Try again later, or use --watch." ;;
esac
if [ "$RERUN" = 1 ]; then gh run rerun "$RUN" --failed && ok "Re-running the failed jobs of run $RUN. Check later with: scripts/repair.sh --watch"; exit 0; fi

LOG="$LOG_DIR/ci-failure-$RUN.txt"
{ echo "# GitHub run $RUN on branch $BR: $st"; gh run view "$RUN" --json jobs,headSha,displayTitle -q '"commit: \(.headSha[0:7]) \(.displayTitle)", (.jobs[] | select(.conclusion=="failure") | "FAILED JOB: \(.name)", (.steps[] | select(.conclusion=="failure") | "   FAILED STEP: \(.name)"))'
  echo; echo "# --- log of the failing steps (last 200 lines) ---"; gh run view "$RUN" --log-failed 2>/dev/null | tail -200; } > "$LOG"

# Plain-words classification of WHY it failed
kind="code"; why="a test or a build step failed. This is probably a real problem in the code or the tests."
# the failing STEP's name is a reliable signal even when GitHub no longer keeps the log text
grep -q 'FAILED STEP: Wait for the deploy' "$LOG" && { kind="hosting"; why="the pipeline waited for your host (Vercel/Render ...) to finish deploying and gave up. Usually the host was slow, or auto-deploy did not start for this commit."; }
grep -q 'FAILED STEP: Test integrity' "$LOG" && { kind="tests"; why="the integrity check failed: code changed without tests, or a test was deleted, skipped or weakened."; }
grep -q 'FAILED STEP: Security check' "$LOG" && { kind="security"; why="the security check failed (a secret in code, a tracked .env file, or a vulnerable dependency)."; }
grep -qE 'FAILED STEP: (Install dependencies|Start the app)' "$LOG" && { kind="build"; why="installing or starting the project failed on GitHub's clean machine (a missing dependency, database or command)."; }
[ "$(grep -c . <(sed '1,/^# --- log/d' "$LOG"))" -gt 0 ] || echo "(GitHub no longer keeps the text log of this run; judging by the failing step only)" >> "$LOG"
grep -qiE 'TEST INTEGRITY FAILED' "$LOG" && { kind="tests"; why="the integrity check failed: code changed without tests, or a test was deleted, skipped or weakened. Add or restore tests; never weaken them."; }
grep -qiE 'SECURITY CHECK FAILED|secret|vulnerab' "$LOG" && grep -qiE 'FAIL.*SECURITY|SECURITY.*FAIL' "$LOG" && { kind="security"; why="the security check failed (a secret in code, a tracked .env file, or a vulnerable dependency)."; }
grep -qiE 'did not reach commit|did not answer|no successful website deployment|does not answer|ETIMEDOUT|ECONNRESET|ENOTFOUND|socket hang up|rate limit|HTTP 429|HTTP 50[234]|runner.*(lost|shutdown)|The operation was canceled|Unable to (download|resolve)' "$LOG" && { kind="hosting"; why="the hosting or network was slow or unreachable (deploy not finished, cold start, network hiccup). Usually NOT a code problem: check your host's dashboard, then re-run with --rerun."; }
grep -qiE 'Vercel deployment .* failed|deployment of .* failed' "$LOG" && { kind="hosting"; why="the host (Vercel/Render ...) reports that its own deployment failed. Open the host's dashboard and read its build log: the cause is there."; }
grep -qiE 'npm ERR|Cannot find module|ModuleNotFound|No matching distribution' "$LOG" && ! grep -qiE '\[(chromium|firefox|api)\]' "$LOG" && { kind="build"; why="installing or building the project failed on GitHub's clean machine (a missing dependency or command)."; }

echo; echo "Run $RUN on '$BR' FAILED."; sed -n '2,6p' "$LOG" | sed 's/^/  /'
echo; echo "Kind of failure: $kind"; echo "In plain words:  $why"; echo "Full log:        $LOG"
case "$kind" in
  hosting) echo "Next: if the host looks healthy, run  scripts/repair.sh --rerun  (re-runs only what failed)." ;;
  *)       echo "Next: tell Claude \"fix the red run\". It reads that log, fixes the root cause locally, runs all tests, and stops. You then say \"push to staging\"." ;;
esac
exit 1
