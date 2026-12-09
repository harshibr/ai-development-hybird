#!/usr/bin/env bash
# THE entry point. One command takes you from "I have a repo" to "ready to develop".
#   scripts/start.sh <repo-url|local-path> [--branch name] [--force] [--no-onboard]    load a project and get it ready
#   scripts/start.sh                                                                    project already loaded: just check it
# It runs, in this order: setup.sh (tools, logins, .env) -> load-project.sh (clone, rules, tests, onboarding,
# pipeline, staging branch) -> doctor.sh (health check). It never pushes anything.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

URL=""; PASS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) PASS+=("$1" "${2:?--branch needs a name}"); shift 2 ;;
    --force|--no-onboard) PASS+=("$1"); shift ;;
    -h|--help) sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1 (usage: scripts/start.sh [repo-url] [--branch name] [--force] [--no-onboard])" ;;
    *) URL="$1"; shift ;;
  esac
done

printf '\n\033[1mStep 1 of 3: this computer\033[0m\n'
"$ROOT/scripts/setup.sh" || die "Setup found a problem (see above). Fix it, then run scripts/start.sh again."

printf '\n\033[1mStep 2 of 3: the project\033[0m\n'
CURRENT="$(sed -n 's/^REPO_URL=//p' "$ROOT/config/active.env" 2>/dev/null | head -1)"
if [ -n "$URL" ] && [ -d "$CODE_DIR/.git" ] && [ "${URL%.git}" = "${CURRENT%.git}" ] && [ ${#PASS[@]} -eq 0 ]; then
  ok "This project is already loaded. (To refresh its rules and pipeline: scripts/update-project.sh)"
elif [ -n "$URL" ]; then
  "$ROOT/scripts/load-project.sh" "$URL" "${PASS[@]}" || die "Loading failed (see above). The previously loaded project, if any, was not touched."
elif [ -d "$CODE_DIR/.git" ]; then
  ok "Using the loaded project: ${CURRENT:-workspace/code}"
else
  die "No project is loaded. Run: scripts/start.sh https://github.com/OWNER/REPO.git"
fi

printf '\n\033[1mStep 3 of 3: health check\033[0m\n'
"$ROOT/scripts/doctor.sh" && DOC=0 || DOC=1

cat <<EOF

━━━ What to do next ━━━
 1. $( [ "$DOC" = 1 ] && echo "Fix the ✖ lines above, then run scripts/doctor.sh again." || echo "Health check passed." )
 2. Fill the values you need in .env (each one is explained inside the file).
 3. Start working:               scripts/dev.sh
 4. When you want it online:     say "push to staging", later "move to production"
 5. Once per project, GitHub:    set the secrets/variables the pipeline needs (START-HERE.md, step 7)
 Nothing has been pushed. Nothing will be until you say so.
EOF
exit "$DOC"
