#!/usr/bin/env bash
# Tell the developer what the loaded project ALREADY has: tests, CI/CD workflows, branches, and how each one runs.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
cd "$CODE_DIR"
echo "━━━ What this project already has ━━━"
echo "Branches on GitHub:"; git branch -r | grep -v HEAD | sed 's#origin/#   #'
git ls-remote --exit-code --heads origin "$STAGING_BRANCH" >/dev/null 2>&1 && echo "   -> '$STAGING_BRANCH' exists: it will be used" || echo "   -> no '$STAGING_BRANCH' yet: it will be created from the default branch on the first push"

echo; echo "Tests the project already contains (before our harness):"
found=0
while IFS= read -r f; do
  d="$(dirname "$f")"; s="$(grep -E '"test"[[:space:]]*:' "$f" 2>/dev/null | head -1 | sed 's/^[[:space:]]*//')"
  [ -n "$s" ] && { echo "   $d: npm script  $s   -> run with: (cd $d && npm test)"; found=1; }
done < <(git ls-files | grep -E '(^|/)package\.json$')
tf="$(git ls-files | grep -E '(\.|_)(test|spec)\.[a-z]+$|(^|/)(tests?|__tests__|e2e|spec)/' | grep -v "^$TESTS_SUBDIR/" | head -8)"
[ -n "$tf" ] && { echo "$tf" | sed 's/^/   file: /'; found=1; }
for t in pytest.ini tox.ini conftest.py; do git ls-files | grep -q "$t" && { echo "   Python tests: run with  python3 -m pytest"; found=1; break; }; done
[ "$found" = 0 ] && echo "   none. We add browser (Playwright) and API tests in $TESTS_SUBDIR/, and Claude writes more with every task."

echo; echo "CI/CD workflows the project already contains:"
wf="$(git ls-files .github/workflows 2>/dev/null)"
if [ -z "$wf" ]; then echo "   none. We create .github/workflows/pipeline.yml (test -> staging -> main -> live)."
else
  for f in $wf; do
    echo "   $f"
    echo "      runs on:  $(sed -n '/^on:/,/^[a-z]/p' "$f" | grep -vE '^(on:|[a-z])' | tr -s ' \n' ' ' | cut -c1-110)"
    echo "      jobs:     $(grep -E '^  [a-zA-Z0-9_-]+:[[:space:]]*$' "$f" | tr -d ' :' | paste -sd, -)"
  done
  echo "   These run on GitHub by themselves when the trigger above happens. We leave them untouched."
fi
echo
