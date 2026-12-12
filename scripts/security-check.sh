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

# HYBRID: inside a development task (aidev verify sets AIDEV_DEP_AUDIT_BASELINE) the audit separates advisories that were ALREADY in the original
# commit (reported as security debt, never "clean") from advisories this task introduced (a real failure). Without that variable
# (staging, release.sh, ship.sh, the project's pipeline) the original strict audit below runs unchanged.
if [ -n "${AIDEV_DEP_AUDIT_BASELINE:-}" ]; then
  info "Dependency audit (advisories introduced by this task, compared with the original commit)"
  ran=0; skipped=0
  out=$(node "$ROOT/scripts/aidev-audit.js" check "$CODE_DIR" --baseline "$AIDEV_DEP_AUDIT_BASELINE" 2>&1); rc=$?
  printf '%s\n' "$out" | grep -v '^AUDIT_RESULT' | sed 's/^/  /'
  res=$(printf '%s\n' "$out" | sed -n 's/^AUDIT_RESULT //p' | tail -1)
  [ -n "$res" ] || { warn "the advisory comparison produced no result: treated as skipped"; res="ran=0 skipped=1 new=0 preexisting=0"; }
  ran=$(printf '%s' "$res" | sed -n 's/.*ran=\([0-9]*\).*/\1/p'); skipped=$(printf '%s' "$res" | sed -n 's/.*skipped=\([0-9]*\).*/\1/p')
  [ "$rc" = 0 ] || bad=1
  [ -f requirements.txt ] && { warn "requirements.txt is not compared with a baseline: SKIPPED"; skipped=$((skipped+1)); }
  echo "AUDIT_DEBT $(printf '%s' "$res" | sed 's/ran=[0-9]* skipped=[0-9]* //')"
else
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
fi
echo "AUDIT_SUMMARY ran=$ran skipped=$skipped"

[ "$bad" = 0 ] && ok "SECURITY CHECK PASSED" || die "SECURITY CHECK FAILED"
