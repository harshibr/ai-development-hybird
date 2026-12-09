#!/usr/bin/env bash
# Bring the LOADED project up to date with this server (after you did "git pull" in the server folder).
#   scripts/update-project.sh              refresh Claude's rules, add missing test-harness files, and REPORT if the pipeline is out of date
#   scripts/update-project.sh --pipeline   also rewrite the project's GitHub pipeline files from the current templates
# It never touches your code, never overwrites your tests, never commits, never pushes.
# Pipeline changes are plain local edits in workspace/code: review them with `git diff` there; they go to GitHub only when you say "push to staging".
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
PIPE=0
for a in "$@"; do case "$a" in --pipeline) PIPE=1 ;; *) die "usage: scripts/update-project.sh [--pipeline]" ;; esac; done

# 1. Claude's rules. CLAUDE.local.md is generated from docs/project-rules.md and is not committed, so it is always safe to refresh.
info "Claude's rules"
if [ -f "$CODE_DIR/CLAUDE.local.md" ] && cmp -s "$ROOT/docs/project-rules.md" "$CODE_DIR/CLAUDE.local.md"; then ok "already up to date"
else
  cp "$ROOT/docs/project-rules.md" "$CODE_DIR/CLAUDE.local.md" && ok "CLAUDE.local.md refreshed from docs/project-rules.md"
  grep -qxF 'CLAUDE.local.md' "$CODE_DIR/.git/info/exclude" 2>/dev/null || printf '%s\n' node_modules/ playwright-report/ test-results/ CLAUDE.local.md >> "$CODE_DIR/.git/info/exclude"
fi

# 2. Test harness: ADD files the project does not have yet. Anything that exists is kept, and a different one is only reported.
info "Test harness ($TESTS_SUBDIR/)"
if [ ! -d "$TEST_DIR" ]; then mkdir -p "$TEST_DIR"; fi
added=0; differs=()
while IFS= read -r f; do
  rel="${f#"$ROOT/templates/tests/"}"
  if [ ! -e "$TEST_DIR/$rel" ]; then mkdir -p "$(dirname "$TEST_DIR/$rel")" && cp "$f" "$TEST_DIR/$rel" && { echo "   + added $TESTS_SUBDIR/$rel"; added=$((added + 1)); }
  elif ! cmp -s "$f" "$TEST_DIR/$rel"; then
    case "$rel" in modules.json|api/*|e2e/*) ;; *) differs+=("$rel") ;; esac   # modules.json and the specs belong to the project
  fi
done < <(find "$ROOT/templates/tests" -type f -not -path '*/node_modules/*' | sort)
[ "$added" = 0 ] && ok "no missing files"
if [ ${#differs[@]} -gt 0 ]; then
  warn "These harness files differ from the current template (kept as they are; your project may have changed them on purpose):"
  printf '     %s\n' "${differs[@]}" >&2
  echo "   To take the template's version of one: cp templates/tests/<file> workspace/code/$TESTS_SUBDIR/<file>   (then review with git diff)"
fi

# 3. Pipeline: render into place, compare with what was there, and keep the result only with --pipeline.
info "GitHub pipeline"
W="$CODE_DIR/.github/workflows"
if ls "$W"/*.y*ml >/dev/null 2>&1 && [ ! -f "$W/pipeline.yml" ]; then
  ok "the project uses its own workflows: not touched"
else
  SNAP="$RUN_DIR/update-snapshot"; rm -rf "$SNAP"; mkdir -p "$SNAP"
  [ -f "$W/pipeline.yml" ] && cp "$W/pipeline.yml" "$SNAP/pipeline.yml"
  [ -d "$CODE_DIR/.github/ci" ] && cp -a "$CODE_DIR/.github/ci" "$SNAP/ci"
  "$ROOT/scripts/seed-pipeline.sh" --force >/dev/null || { warn "could not render the pipeline"; }
  CHANGED=""
  if [ ! -f "$SNAP/pipeline.yml" ]; then CHANGED="(there was no pipeline: a new one was created)"
  else
    CHANGED="$( { diff -rq "$SNAP/pipeline.yml" "$W/pipeline.yml"; if [ -d "$SNAP/ci" ]; then diff -rq "$SNAP/ci" "$CODE_DIR/.github/ci"; else echo "Only in $CODE_DIR/.github: ci"; fi; } 2>&1 \
      | sed -e "s#^Files .* and \(.*\) differ#changed: \1#" -e "s#^Only in $SNAP/ci: \(.*\)#removed: .github/ci/\1#" -e "s#^Only in \(.*\): \(.*\)#new: \1/\2#" -e "s#$CODE_DIR/##g" -e 's#^#   #' )"
  fi
  if [ -z "$CHANGED" ]; then ok "the pipeline is already current"
  elif [ "$PIPE" = 1 ]; then
    ok "pipeline files rewritten from the current templates. Review: git -C workspace/code diff .github"
    printf '%s\n' "$CHANGED"
  else
    # preview only: put back exactly what was there
    rm -rf "$CODE_DIR/.github/ci" "$W/pipeline.yml"
    [ -f "$SNAP/pipeline.yml" ] && cp "$SNAP/pipeline.yml" "$W/pipeline.yml"
    [ -d "$SNAP/ci" ] && cp -a "$SNAP/ci" "$CODE_DIR/.github/ci"
    warn "the pipeline is OUT OF DATE (nothing was changed). Differences:"
    printf '%s\n' "$CHANGED" >&2
    echo "   To update it: scripts/update-project.sh --pipeline"
  fi
  rm -rf "$SNAP"
fi
echo
ok "Done. Nothing was committed or pushed."
