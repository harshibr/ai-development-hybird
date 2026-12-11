#!/usr/bin/env bash
# Open Claude Code with the hybrid plugin loaded (slash commands /aidev:onboard, /aidev:develop, /aidev:release ...).
#   scripts/dev.sh [claude args...]
# If a project is already loaded and onboarded, its app is started first (for browsing). If none is loaded yet, Claude still
# opens: type  /aidev:onboard <repo-url-or-local-path>  to load one. NOTHING is committed, pushed or deployed from here.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
command -v claude >/dev/null || die "Claude Code CLI not found. Install it (npm install -g @anthropic-ai/claude-code), run 'claude' once and use /login"
[ -f "$ROOT/plugin/aidev/.claude-plugin/plugin.json" ] || die "plugin/aidev is missing: re-clone the platform"
command -v gh >/dev/null && ! gh auth status >/dev/null 2>&1 && warn "GitHub is not logged in; releasing to staging will fail. Run: gh auth login"

if [ -e "$CODE_DIR/.git" ]; then
  if [ -f "$ROOT/config/generated.env" ] || [ -n "${START_CMD:-}" ]; then
    [ "$SHIP_TARGET" = staging ] && "$ROOT/scripts/branch-setup.sh"
    "$ROOT/scripts/app.sh" start || warn "The dev app did not start; Claude can still work on the code."
    PROJ="$(git -C "$CODE_DIR" remote get-url origin 2>/dev/null) [$(git -C "$CODE_DIR" rev-parse --abbrev-ref HEAD)]"
  else PROJ="loaded but not onboarded yet: run /aidev:onboard"; fi
else PROJ="none yet: run /aidev:onboard <repo-url-or-local-path>"; fi
cat <<EOF

━━━ AI development (hybrid) ━━━
 Project : $PROJ
 Plugin  : $ROOT/plugin/aidev  (loaded for this session)
 Flow    : /aidev:onboard <repo>            load a project, approve its commands in your terminal
           /aidev:develop <requirement>     [--light] [--no-ui]  spec -> tests first -> code -> verify -> review
           /aidev:release staging           after the task is completed (you run the approve/release commands)
 Approvals are typed in YOUR terminal (node scripts/aidev.js approve ...). Nothing is committed or pushed by Claude.

EOF
cd "$ROOT" && exec claude --plugin-dir "$ROOT/plugin/aidev" "$@"
