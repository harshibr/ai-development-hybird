#!/usr/bin/env bash
# Guards the quality of what Claude changed (compares the working tree with HEAD):
#  1. new behaviour must come with tests (source changed => a test file changed too)
#  2. existing tests may be added to, never deleted, skipped or weakened
#  3. new/changed tests must really check something: no tautologies, no test without an assertion, no swallowed errors,
#     no fixed sleeps, no file whose only assertions are "something exists". A deliberate exception: put  // aidev:allow  on that line.
# Override for pure docs/refactor work: AIDEV_ALLOW_NO_TESTS=1
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
SELJS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/select-tests.js"   # absolute, before we change directory (also used from .github/ci on GitHub)
cd "$CODE_DIR"; bad=0; BASE="${AIDEV_BASE:-HEAD}"
TESTRE='(^|/)(tests?|__tests__|e2e|spec)/|\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|/)test_[^/]*\.py$'
OTHERRE='\.(md|txt)$|^docs/|^\.github/|package-lock\.json$|\.lock$|(^|/)\.gitignore$|^LICENSE'

# APPROVED REMOVALS: when a feature is really removed, its tests must go too. ONLY THE DEVELOPER approves that, by having a line
#   - `tests/e2e/old-feature.spec.js` - why the feature was removed (approved YYYY-MM-DD)
# in docs/removed-tests.md (in the project). A listed test file may then be deleted or lose checks. Everything else stays protected.
approved=""
[ -f docs/removed-tests.md ] && approved=$(grep -oE '^- `[^`]+`' docs/removed-tests.md | sed -E 's/^- `//; s/`$//' || true)
is_approved() { [ -n "$approved" ] && printf '%s\n' "$approved" | grep -qxF "$1"; }

# A ROLLBACK commit (made by scripts/release.sh rollback) may remove what it undoes, including that change's tests.
# It is accepted ONLY if its files are exactly the files of an earlier commit named in its message, so nothing new can hide in it.
is_rollback() { # commit
  local c="$1" subj prev
  subj="$(git log -1 --format=%s "$c" 2>/dev/null)"
  [[ "$subj" =~ ^Rollback:\ return\ to\ ([0-9a-f]{7,40}) ]] || return 1
  prev="${BASH_REMATCH[1]}"
  git rev-parse --verify -q "$prev^{commit}" >/dev/null || return 1
  git merge-base --is-ancestor "$prev" "$c" || return 1
  [ "$(git rev-parse "$c^{tree}")" = "$(git rev-parse "$prev^{tree}")" ]
}
if git diff --quiet HEAD 2>/dev/null && [ -z "$(git ls-files --others --exclude-standard)" ]; then
  if is_rollback HEAD || { git rev-parse --verify -q HEAD^2 >/dev/null && is_rollback HEAD^2; }; then
    ok "TEST INTEGRITY PASSED (rollback commit: identical to an earlier verified version, or merges one)"; exit 0
  fi
fi

changed=$( { git diff --name-only "$BASE"; git ls-files --others --exclude-standard; } | sort -u )
[ -n "$changed" ] || { ok "no changes"; exit 0; }
tests_changed=$(echo "$changed" | grep -E "$TESTRE" | grep -vE '(^|/)(helpers/fixtures\.js|playwright\.config\.js|package(-lock)?\.json)$' || true)
src_changed=$(echo "$changed" | grep -vE "$TESTRE" | grep -vE "$OTHERRE" || true)

info "Test integrity"
# 2a deleted tests
deleted=$(git diff --name-status "$BASE" | awk '$1=="D"{print $2}' | grep -E "$TESTRE" || true)
unapproved=""
for f in $deleted; do
  if is_approved "$f"; then info "approved removal (docs/removed-tests.md): $f"; else unapproved="$unapproved$f"$'\n'; fi
done
[ -n "$unapproved" ] && { warn "test files deleted without the developer's approval (to remove a test of a removed feature, the developer adds it to docs/removed-tests.md):"; printf '%s' "$unapproved" >&2; bad=1; }
# the files whose checks are compared below: changed test files, minus the ones the developer approved for removal
tfiles=""
for f in $(echo "$changed" | grep -E "$TESTRE"); do is_approved "$f" || tfiles="$tfiles $f"; done
# 2b skipped / focused tests
skips='(\.skip\(|\.only\(|\.fixme\(|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip|t\.Skip\()'
added_lines=$( { git diff "$BASE" -U0 -- $(echo "$changed" | grep -E "$TESTRE" | tr '\n' ' ') 2>/dev/null | grep -E '^\+[^+]'; \
  for f in $(git ls-files --others --exclude-standard | grep -E "$TESTRE"); do sed 's/^/+/' "$f"; done; } 2>/dev/null )
echo "$added_lines" | grep -E "$skips" >/dev/null && { warn "a test was skipped or focused (.skip/.only/.fixme)"; echo "$added_lines" | grep -E "$skips" >&2; bad=1; }
# 2c fewer assertions than before
asserts='(expect\(|assert[A-Za-z_.]*\(|assert )'
rm_n=0
[ -n "$tfiles" ] && rm_n=$(git diff "$BASE" -U0 -- $tfiles 2>/dev/null | grep -E '^-[^-]' | grep -cE "$asserts" || true)
ad_n=$(echo "$added_lines" | grep -cE "$asserts" || true)
[ "${rm_n:-0}" -gt "${ad_n:-0}" ] && { warn "assertions were removed ($rm_n removed, $ad_n added): fix the code, not the test"; bad=1; }
# 2d CHANGED-ASSERTION REPORT: for every existing test file that was edited, show each check that was removed or changed
#    (old line -> new line) so a weakened test cannot pass unseen. It FAILS when a file loses more specific checks
#    (exact text/value/count/url ...) than it gains. Developer-approved exception: AIDEV_ALLOW_WEAKER=1
weak_re='toBeVisible|toBeDefined|toBeTruthy|not\.toBeNull|not\.toBeUndefined|toBeAttached|toBeInTheDocument'
# only real assertions count here (helper calls such as assertMayRegister(...) are not test checks)
check_re='(expect\(|assert\.[A-Za-z]+\(|assert\(|assert )'
for f in $(git diff --name-only --diff-filter=M "$BASE" | grep -E "$TESTRE" | grep -vE '(^|/)(helpers/fixtures\.js|playwright\.config\.js|package(-lock)?\.json)$'); do
  is_approved "$f" && { info "approved removal of checks (docs/removed-tests.md): $f"; continue; }
  d=$(git diff "$BASE" -U0 -- "$f" | grep -E '^[-+][^-+]' || true)
  old=$(printf '%s\n' "$d" | grep -E '^-' | sed 's/^-[[:space:]]*//' | grep -E "$check_re" | sort -u || true)
  new=$(printf '%s\n' "$d" | grep -E '^\+' | sed 's/^+[[:space:]]*//' | grep -E "$check_re" | sort -u || true)
  gone=$(comm -23 <(printf '%s\n' "$old") <(printf '%s\n' "$new") | grep -v '^$' || true)   # checks that exist no more, word for word
  came=$(comm -13 <(printf '%s\n' "$old") <(printf '%s\n' "$new") | grep -v '^$' || true)
  [ -n "$gone$came" ] || continue
  info "Changed checks in $f (read these: this is where a test could have been weakened)"
  [ -n "$gone" ] && printf '%s\n' "$gone" | sed 's/^/   - /' >&2
  [ -n "$came" ] && printf '%s\n' "$came" | sed 's/^/   + /' >&2
  s_gone=$(printf '%s\n' "$gone" | grep -v '^$' | grep -cvE "$weak_re" || true)
  s_came=$(printf '%s\n' "$came" | grep -v '^$' | grep -cvE "$weak_re" || true)
  if [ "${s_gone:-0}" -gt "${s_came:-0}" ] && [ "${AIDEV_ALLOW_WEAKER:-0}" != 1 ]; then
    warn "$f: $s_gone specific checks removed or changed, only $s_came specific checks added: the test got weaker. Fix the code, not the test."; bad=1
  fi
done
# 2e THE TEST MAP (tests/modules.json) decides which tests "related" runs, so it is protected like the tests are:
#    it may grow, but an 'always' test, a 'shared' file, a module, a module's test or a 'needs' link may not disappear.
#    Also reported: source files that belong to no module, and tests that no module lists (so the map cannot go stale quietly).
#    Deliberate shrink (a feature was removed): AIDEV_ALLOW_MAP_SHRINK=1, or the removed test is approved in docs/removed-tests.md.
MAPF="${TESTS_SUBDIR:-tests}/modules.json"
if command -v node >/dev/null 2>&1 && [ -f "$MAPF" ]; then
  old_map="$(git show "$BASE:$MAPF" 2>/dev/null || true)"
  map_out="$(OLD_MAP="$old_map" APPROVED="$approved" CHANGED="$changed" SUB="${TESTS_SUBDIR:-tests}" node -e '
    const fs=require("fs"); const sub=process.env.SUB;
    let nw; try{ nw=JSON.parse(fs.readFileSync(sub+"/modules.json","utf8")); }catch(e){ console.log("BAD the map is not valid JSON"); process.exit(0); }
    const appr=new Set((process.env.APPROVED||"").split("\n").filter(Boolean));
    const okRemoved=(t)=>appr.has(sub+"/"+t);
    if(process.env.OLD_MAP){
      let old; try{ old=JSON.parse(process.env.OLD_MAP); }catch(e){ old=null; }
      if(old){
        const gone=(a,b)=>(a||[]).filter(x=>!(b||[]).includes(x));
        for(const t of gone(old.always,nw.always)) if(!okRemoved(t)) console.log("BAD removed from always: "+t);
        for(const p of gone(old.shared,nw.shared)) console.log("BAD removed from shared: "+p);
        for(const [n,m] of Object.entries(old.modules||{})){
          const x=(nw.modules||{})[n];
          if(!x){ console.log("BAD module removed: "+n); continue; }
          for(const t of gone(m.tests,x.tests)) if(!okRemoved(t)) console.log("BAD test removed from module "+n+": "+t);
          for(const f of gone(m.files,x.files)) console.log("BAD file removed from module "+n+": "+f+" (it would no longer trigger that module)");
          for(const d of gone(m.needs,x.needs)) console.log("BAD link removed: "+n+" no longer needs "+d);
        }
      }
    }
    if(process.env.OLD_MAP){ try{ const o=JSON.parse(process.env.OLD_MAP); for(const p of (nw.ignore||[]).filter(x=>!(o.ignore||[]).includes(x))) console.log("WARN the ignore list grew: "+p+" (files there no longer trigger any test; is that intended?)"); }catch(e){} }
    const mods=nw.modules||{}; const listed=new Set([...(nw.always||[])]); Object.values(mods).forEach(m=>(m.tests||[]).forEach(t=>listed.add(t)));
    const under=(f,p)=>{p=p.replace(/\/+$/,"");return f===p||f.startsWith(p+"/");};
    for(const f of process.env.CHANGED.split("\n").filter(Boolean)){
      if(/\.spec\.js$/.test(f)&&f.startsWith(sub+"/")){ if(!listed.has(f.slice(sub.length+1))) console.log("WARN test in no module: "+f); continue; }
      if(f.startsWith(sub+"/")||/\.md$/i.test(f)||f.startsWith("docs/")||f.startsWith(".github/")||/package-lock\.json$|\.lock$|(^|\/)\.gitignore$/.test(f)) continue;
      const inMod=Object.values(mods).some(m=>(m.files||[]).some(p=>under(f,p))); const sh=(nw.shared||[]).some(p=>under(f,p))||(nw.ignore||[]).some(p=>under(f,p));
      if(!inMod&&!sh) console.log("WARN source file in no module and not shared (related will run ALL tests): "+f);
    }' 2>&1)"
  if [ -n "$map_out" ]; then
    echo "$map_out" | sed -n 's/^WARN //p' | while IFS= read -r l; do warn "test map: $l"; done
    if echo "$map_out" | grep -q '^BAD '; then
      echo "$map_out" | sed -n 's/^BAD //p' | while IFS= read -r l; do warn "test map weakened: $l"; done
      if [ "${AIDEV_ALLOW_MAP_SHRINK:-0}" = 1 ]; then warn "allowed by AIDEV_ALLOW_MAP_SHRINK=1"; else bad=1; fi
    fi
  fi
fi

# 2f LINKS THE CODE SHOWS: if a file of module A imports a file of module B, the map must say "A needs B", otherwise a change in B
#    would not re-test A. select-tests.js reads the real imports (JavaScript/TypeScript). Override: AIDEV_ALLOW_MAP_GAPS=1.
if [ -f "$MAPF" ] && { [ ! -f "$SELJS" ] || ! command -v node >/dev/null 2>&1; }; then
  warn "test map: link and scope checks SKIPPED ($( [ -f "$SELJS" ] || echo "select-tests.js not found next to this script; re-run scripts/seed-pipeline.sh --force to refresh it" ) $( command -v node >/dev/null 2>&1 || echo "node not found" ))"
fi
if command -v node >/dev/null 2>&1 && [ -f "$MAPF" ] && [ -f "$SELJS" ]; then
  link_out="$(node "$SELJS" "$CODE_DIR" "${TESTS_SUBDIR:-tests}" --check-links 2>&1 || true)"
  if echo "$link_out" | grep -q '^MISSING='; then
    echo "$link_out" | sed -n 's/^MISSING=//p' | while IFS= read -r l; do warn "test map is missing a link: $l"; done
    if [ "${AIDEV_ALLOW_MAP_GAPS:-0}" = 1 ]; then warn "allowed by AIDEV_ALLOW_MAP_GAPS=1"; else bad=1; fi
  fi
fi

# 2g SCOPE: before coding, the module the task belongs to is declared with  scripts/run-tests.sh related --scope <module>.
#    The declaration is recorded with the commit it was made on (.run/scope.json). If source code changed and no scope was declared
#    for this change, the gate fails (override: AIDEV_ALLOW_NO_SCOPE=1). Files changed OUTSIDE the declared scope are listed for the developer.
#    Only checked on the developer's server (GitHub has no .run) and only for projects whose map has modules.
if [ -n "${RUN_DIR:-}" ] && [ -n "$src_changed" ] && command -v node >/dev/null 2>&1 && [ -f "$MAPF" ] && [ -f "$SELJS" ]; then
  mods_n="$(node -e 'try{console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).modules||{}).length)}catch(e){console.log(0)}' "$MAPF")"
  if [ "${mods_n:-0}" -gt 0 ]; then
    cur_head="$(git rev-parse HEAD 2>/dev/null || echo none)"
    rec_scope=""; rec_head=""
    if [ -f "$RUN_DIR/scope.json" ]; then
      rec_scope="$(sed -n 's/.*"scope":"\([^"]*\)".*/\1/p' "$RUN_DIR/scope.json")"; rec_head="$(sed -n 's/.*"head":"\([^"]*\)".*/\1/p' "$RUN_DIR/scope.json")"
    fi
    if [ -z "$rec_scope" ] || [ "$rec_head" != "$cur_head" ]; then
      warn "no scope was declared for this change. Before working, run: scripts/run-tests.sh related --scope <module> (modules are listed in $MAPF; use --scope any for a change that really spans several)"
      if [ "${AIDEV_ALLOW_NO_SCOPE:-0}" = 1 ]; then warn "allowed by AIDEV_ALLOW_NO_SCOPE=1"; else bad=1; fi
    elif [ "$rec_scope" = any ]; then
      info "scope declared: any (a change that spans several modules)"
    else
      info "scope declared: $rec_scope"
      node "$SELJS" "$CODE_DIR" "${TESTS_SUBDIR:-tests}" --scope "$rec_scope" 2>/dev/null | sed -n 's/^NOTE=\(changed OUTSIDE.*\)/\1/p' | while IFS= read -r l; do warn "$l"; done
    fi
  fi
fi

# 3 quality of the tests themselves (only what this change adds or modifies)
new_test_files=$( { git diff --name-only --diff-filter=AM "$BASE"; git ls-files --others --exclude-standard; } | sort -u | grep -E "$TESTRE" | grep -vE '(^|/)(helpers/fixtures\.js|playwright\.config\.js|package(-lock)?\.json)$' || true)
q_bad=0
if [ -n "$new_test_files" ]; then
  qlines=$( { for f in $new_test_files; do
      if git ls-files --error-unmatch "$f" >/dev/null 2>&1; then git diff "$BASE" -U0 -- "$f" | grep -E '^\+[^+]' | sed 's/^+//'
      else cat "$f"; fi
    done; } 2>/dev/null | grep -v 'aidev:allow' || true )
  chk() { # description, regex
    local hits; hits=$(printf '%s\n' "$qlines" | grep -nE "$2" || true)
    if [ -n "$hits" ]; then warn "$1"; echo "$hits" | head -5 | sed 's/^/   /' >&2; q_bad=1; fi
  }
  chk "tautology assertion (always true, proves nothing)" 'expect\((true|1)\)\.(toBe|toEqual|toStrictEqual)\((true|1)\)|expect\(true\)\.toBeTruthy\(\)|assert (True|1)$|assert\(true\)|assert\.ok\(true\)'
  chk "empty catch / swallowed error in a test (hides failures)" 'catch *(\([^)]*\))? *\{ *\}|\.catch\(\(\) *=> *(\{ *\})?\)'
  chk "fixed sleep (waitForTimeout / sleep): wait for a condition instead" 'waitForTimeout\(|time\.sleep\(|(^|[^a-zA-Z])sleep\([0-9]'
  # (a condition on process.env is an intentional per-environment check and is allowed)
  qlines_cond=$(printf '%s\n' "$qlines" | grep -v 'process\.env' || true)
  hits=$(printf '%s\n' "$qlines_cond" | grep -nE '(^|[;{])[[:space:]]*if *\(.*\) *\{? *expect\(' || true)
  if [ -n "$hits" ]; then warn "conditional assertion (if (...) expect): the check may silently never run"; echo "$hits" | head -5 | sed 's/^/   /' >&2; q_bad=1; fi
  for f in $new_test_files; do
    [ -f "$f" ] || continue
    total=$(grep -cE "$asserts" "$f" || true)
    weak=$(grep -cE 'toBeDefined\(\)|not\.toBeNull\(\)|not\.toBeUndefined\(\)' "$f" || true)
    if [ "${total:-0}" -gt 0 ] && [ "${weak:-0}" -eq "${total:-0}" ]; then
      warn "$f: every assertion only checks that something exists: assert the actual value or text"; q_bad=1
    fi
    case "$f" in *.js|*.ts|*.jsx|*.tsx|*.mjs)
      tn=$(grep -cE '^[[:space:]]*(test|it)(\.[a-z]+)?\(' "$f" || true)
      if [ "${tn:-0}" -gt "${total:-0}" ]; then warn "$f: $tn tests but only ${total:-0} assertions: some test checks nothing"; q_bad=1; fi ;;
    esac
  done
fi
[ "$q_bad" = 1 ] && { warn "Test quality: make the tests really prove the behaviour. Never silence the check."; bad=1; }
# 1 tests required
if [ -n "$src_changed" ] && [ -z "$tests_changed" ] && [ "${AIDEV_ALLOW_NO_TESTS:-0}" != 1 ]; then
  warn "Code changed but NO test was added or changed. Add test cases for the new behaviour:"
  echo "$src_changed" | sed 's/^/   /' >&2
  bad=1
fi
[ "$bad" = 0 ] && ok "TEST INTEGRITY PASSED" || die "TEST INTEGRITY FAILED"
