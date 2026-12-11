#!/usr/bin/env bash
# One-time setup of this development server: tools and versions, Claude login, GitHub login, .env, permissions, hook self-test.
# Safe to re-run. It changes nothing outside this folder.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
ver_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }   # ver_ge <have> <need>

info "Checking required tools"
missing=0
for t in git node npm curl python3; do
  command -v "$t" >/dev/null && ok "$t" || { warn "$t is missing"; missing=1; }
done
for t in gh claude docker; do
  command -v "$t" >/dev/null && ok "$t" || warn "$t not found (gh = GitHub, claude = AI developer, docker = optional databases)"
done
[ "$missing" = 0 ] || die "Install the missing tools and re-run."
ver_ge "$(git --version | awk '{print $3}')" 2.31 || die "git is too old (2.31 or newer is needed)"
ver_ge "$(python3 -c 'import sys;print("%d.%d"%sys.version_info[:2])')" 3.9 || die "python3 is too old (3.9 or newer is needed)"
nv="$(node -v)"; major="${nv#v}"; major="${major%%.*}"
[ "$major" -ge 20 ] || die "Node $nv is not supported (Node 20 or newer; 22 is recommended). Install: nvm install 22 && nvm alias default 22"
[ "$major" = 22 ] && ok "node $nv" || warn "Node $nv works, but 22 is recommended (it is what GitHub's tests use): nvm install 22 && nvm alias default 22"
if command -v claude >/dev/null; then
  cv="$(claude --version 2>/dev/null | awk '{print $1}')"
  ver_ge "${cv:-0}" 2.1 || die "Claude Code ${cv:-?} is too old (2.1 or newer is needed for plugins and hooks)"
fi

info "Claude login"
command -v claude >/dev/null && { claude auth status >/dev/null 2>&1 && ok "logged in" || warn "not logged in: run 'claude' once and use /login"; }

info "GitHub login"
command -v gh >/dev/null && { gh auth status >/dev/null 2>&1 && ok "logged in" || warn "not logged in: run 'gh auth login'"; }

[ -f "$ROOT/.env" ] || { cp "$ROOT/.env.example" "$ROOT/.env"; ok "created .env (add test credentials there; every value is optional)"; }
chmod +x "$ROOT"/scripts/*.sh "$ROOT"/scripts/aidev*.js "$ROOT"/scripts/select-tests.js "$ROOT"/deploy/*.sh 2>/dev/null

info "Hybrid platform"
if command -v claude >/dev/null; then
  claude plugin validate "$ROOT/plugin/aidev" >/dev/null 2>&1 && ok "aidev plugin is valid" || die "the aidev plugin did not validate: claude plugin validate plugin/aidev"
fi
node "$ROOT/scripts/aidev.js" selftest || die "the enforcement hook self-test failed"
echo "   Browsers for the tests download on the first test run. On a fresh Ubuntu, once, run: sudo npx playwright install-deps"
ok "Setup done. Next: scripts/dev.sh   (opens Claude Code with the hybrid plugin), then type /aidev:onboard <repo-url-or-local-path>"
