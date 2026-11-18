#!/usr/bin/env bash
# Tell the project's GitHub pipeline where staging and live are, so it tests the REAL sites after each deploy.
#   scripts/connect-hosting.sh --staging <site-url> [--staging-api <api-url>] --live <site-url> [--live-api <api-url>]
# Sets the GitHub repository variables STAGING_URL, STAGING_API_URL, LIVE_URL, LIVE_API_URL (URLs are not secrets).
# --staging-api / --live-api are only for projects whose API is on a different address than the website (e.g. Vercel + Render).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
command -v gh >/dev/null && gh auth status >/dev/null 2>&1 || die "GitHub CLI is not logged in: run  gh auth login"
set_var() { [ -n "$2" ] || return 0; [[ "$2" =~ ^https?://[^[:space:]]+$ ]] || die "$1 must be a URL starting with http(s)://, got: $2"; (cd "$CODE_DIR" && gh variable set "$1" --body "$2" >/dev/null) && ok "$1 = $2"; }
S=""; SA=""; L=""; LA=""
while [ $# -gt 0 ]; do
  case "$1" in
    --staging) S="$2"; shift 2 ;; --staging-api) SA="$2"; shift 2 ;;
    --live) L="$2"; shift 2 ;;    --live-api) LA="$2"; shift 2 ;;
    *) die "usage: scripts/connect-hosting.sh --staging <url> [--staging-api <url>] --live <url> [--live-api <url>]" ;;
  esac
done
[ -n "$S$SA$L$LA" ] || die "give at least one of --staging --staging-api --live --live-api"
set_var STAGING_URL "$S"; set_var STAGING_API_URL "$SA"; set_var LIVE_URL "$L"; set_var LIVE_API_URL "$LA"
echo "Done. After your host (Vercel, Render ...) deploys a push, the pipeline waits for it and tests the real site."
echo "Tip: for a project whose host reports its commit, add  \"commit\"  to the health endpoint to PROVE which version was tested."
