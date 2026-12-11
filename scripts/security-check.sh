#!/usr/bin/env bash
# Basic security gate: 1. no secrets in changed/new code  2. .env not tracked  3. dependency audit (high+)
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
cd "$CODE_DIR"; bad=0; BASE="${AIDEV_BASE:-HEAD}"

info "Secret scan (changed and new files)"
PATTERN='(AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{30,}|gho_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(password|passwd|secret|api[_-]?key|token)["'"'"' ]*[:=][ ]*["'"'"'][^"'"'"' ]{8,}["'"'"'])'
files=$( { git diff --name-only "$BASE"; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u )
for f in $files; do
  [ -f "$f" ] || continue
  case "$f" in *package-lock.json|*.lock|*.png|*.jpg|*.svg|*.ico|*.woff*) continue ;; esac
  if grep -InE "$PATTERN" "$f" 2>/dev/null | grep -viE 'process\.env|os\.environ|example|placeholder|changeme|\$\{' ; then
    warn "possible secret in $f"; bad=1
  fi
done

info "Tracked env files"
if git ls-files | grep -E '(^|/)\.env($|\.[a-z]+$)' | grep -v '\.example$' | grep -q .; then
  warn "an .env file is tracked by git"; bad=1
fi

info "Dependency audit (every folder with a lockfile)"
ran=0; skipped=0
while IFS= read -r pj; do
  dir=$(dirname "$pj")
  node -e 'const p=require(require("path").resolve(process.argv[1]));process.exit(Object.keys(Object.assign({},p.dependencies,p.devDependencies,p.optionalDependencies)).length?1:0)' "$pj" 2>/dev/null && { ok "$dir: no dependencies declared, nothing to audit"; continue; }
  [ -f "$dir/package-lock.json" ] || { warn "$dir: package.json without package-lock.json: not audited"; skipped=$((skipped+1)); continue; }
  out=$(cd "$dir" && npm audit --audit-level=high --omit=dev 2>&1); rc=$?
  if [ "$rc" = 0 ]; then ok "npm audit $dir: no high/critical"; ran=$((ran+1))
  elif echo "$out" | grep -qiE 'ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network|audit endpoint returned an error|ENOAUDIT'; then warn "npm audit $dir could not reach the registry: SKIPPED"; skipped=$((skipped+1))
  else warn "npm audit $dir found high/critical vulnerabilities (REAL FINDING, not a skip):"; echo "$out" | grep -E "^[a-z@].* [0-9]|Severity|GHSA" | head -12 | sed 's/^/     /'; bad=1; ran=$((ran+1)); fi
done < <(find . -name package.json -not -path '*/node_modules/*' -not -path './.git/*' | sort)
if [ -f requirements.txt ]; then
  if command -v pip-audit >/dev/null; then pip-audit -r requirements.txt >/dev/null 2>&1 && { ok "pip-audit clean"; ran=$((ran+1)); } || { warn "pip-audit found issues or could not run"; bad=1; ran=$((ran+1)); }
  else warn "requirements.txt present but pip-audit is not installed: SKIPPED"; skipped=$((skipped+1)); fi
fi
[ "$ran" = 0 ] && [ "$skipped" = 0 ] && warn "no dependency manifest found: nothing audited"
echo "AUDIT_SUMMARY ran=$ran skipped=$skipped"

[ "$bad" = 0 ] && ok "SECURITY CHECK PASSED" || die "SECURITY CHECK FAILED"
