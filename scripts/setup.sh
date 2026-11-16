#!/usr/bin/env bash
# One-time setup of this development server (plan steps 1 and 2): tools, Claude login, GitHub login.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

info "Checking required tools"
missing=0
for t in git node npm curl; do
  command -v "$t" >/dev/null && ok "$t" || { warn "$t is missing"; missing=1; }
done
for t in gh claude docker; do
  command -v "$t" >/dev/null && ok "$t" || warn "$t not found (gh = GitHub, claude = AI developer, docker = optional databases)"
done
[ "$missing" = 0 ] || die "Install the missing tools and re-run."

info "Claude login"
command -v claude >/dev/null && { claude auth status >/dev/null 2>&1 && ok "logged in" || warn "not logged in: run 'claude' once and use /login"; }

info "GitHub login"
command -v gh >/dev/null && { gh auth status >/dev/null 2>&1 && ok "logged in" || warn "not logged in: run 'gh auth login'"; }

[ -f "$ROOT/.env" ] || { cp "$ROOT/.env.example" "$ROOT/.env"; ok "created .env (add test credentials there)"; }
chmod +x "$ROOT"/scripts/*.sh "$ROOT"/deploy/*.sh
ok "Setup done. Next: scripts/load-project.sh <repo-url>"
