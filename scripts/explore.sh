#!/usr/bin/env bash
# "Explore it like a person": open the app in a real browser at phone/tablet/desktop size, try awkward input, then have Claude LOOK at
# the screenshots and report what is wrong, in plain words. It reports; it never edits code and never pushes.
#   scripts/explore.sh [--target dev|staging|live] [--url https://...] [--look] [--no-ai]
#   dev / staging : looks AND probes (types into the app: empty, long, special characters, double click). Test data is labelled explore-xxxx
#   live          : look only (screenshots + checks). It never types into live.
# Output: logs/explore-<time>/  (screenshots, findings.json, report.md)
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
TARGET=dev; URL_OVERRIDE=""; LOOK=0; AI=1
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;; --url) URL_OVERRIDE="$2"; shift 2 ;;
    --look) LOOK=1; shift ;; --no-ai) AI=0; shift ;;
    *) die "usage: scripts/explore.sh [--target dev|staging|live] [--url https://...] [--look] [--no-ai]" ;;
  esac
done
if [ -n "$URL_OVERRIDE" ]; then URL="$URL_OVERRIDE"; else URL="$(target_url "$TARGET")"; fi
MODE=probe; { [ "$TARGET" = live ] || [ "$LOOK" = 1 ]; } && MODE=look
[ "$TARGET" = live ] && info "Live: look only. Nothing will be typed into the live site."

# Playwright needs Node 20+
NODE=node
if ! node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null; then
  for d in $(ls -d "$HOME"/.nvm/versions/node/v2*/bin 2>/dev/null | sort -V | tail -1); do export PATH="$d:$PATH"; done
fi
[ -d "$TEST_DIR/node_modules/playwright" ] || { (cd "$TEST_DIR" && npm install --no-audit --no-fund >/dev/null) || die "could not install the test tooling"; }
[ -f "$RUN_DIR/browsers.ok" ] || { (cd "$TEST_DIR" && npx playwright install chromium firefox) && touch "$RUN_DIR/browsers.ok" || die "browser install failed"; }
if [ "$TARGET" = dev ]; then
  curl -fsS -o /dev/null --max-time 3 "$URL${HEALTH_PATH}" 2>/dev/null || { info "App not running; starting it"; "$ROOT/scripts/app.sh" start || die "cannot start the app"; }
fi

OUT="$LOG_DIR/explore-$(date +%Y%m%d-%H%M%S)"
info "Exploring $URL in a real browser ($MODE mode) ..."
node "$ROOT/scripts/explore.mjs" --url "$URL" --out "$OUT" --tests "$TEST_DIR" --mode "$MODE" || die "the explorer failed"

if [ "$AI" = 1 ] && command -v claude >/dev/null; then
  info "Claude is looking at the screenshots ..."
  SHOTS="$(ls "$OUT"/*.png 2>/dev/null | tr '\n' ' ')"
  PROMPT="You are a careful QA tester looking at a web app the way a real person would. Screenshots are in $OUT (phone 390px, tablet 768px, desktop 1280px, and probes of awkward input). Automatic checks are in $OUT/findings.json. Look at EVERY screenshot (use Read on each png): $SHOTS
Write a short report in simple words:
1. What looks wrong or ugly or confusing (layout, overlapping, cut-off text, unreadable colours, tiny buttons, empty states, error messages). Say which screenshot.
2. What the automatic findings mean for a real user.
3. What worked well (one or two lines).
4. A ranked list: the top problems to fix first, each with a one-line description a developer can turn into a failing test.
Be honest: if everything looks fine, say so. Do not invent problems you cannot see. Do not edit any file. Do not run commands."
  (cd "$ROOT" && claude -p "$PROMPT" --allowedTools "Read" --max-turns 30 > "$OUT/report.md" 2>"$OUT/claude.err") || warn "Claude could not write the report (see $OUT/claude.err); the screenshots and findings.json are still there"
  [ -s "$OUT/report.md" ] && { echo; cat "$OUT/report.md"; }
fi
echo; ok "Evidence: $OUT  (screenshots, findings.json${AI:+, report.md})"
echo "Next: tell Claude which problems to fix. Each gets a failing test first, then the fix."
