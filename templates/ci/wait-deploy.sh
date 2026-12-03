#!/usr/bin/env bash
# Wait until the hosted website and API are running the commit that was just pushed, before any test touches them.
#   wait-deploy.sh <site-url> [api-url] <sha>      needs GH_TOKEN and GITHUB_REPOSITORY (set by the pipeline)
# Works with hosts that report to GitHub (Vercel, Netlify, Render checks ...) and with APIs whose /api/health returns {"commit": "<sha>"}.
# Where a host gives no signal, it says so and falls back to "the site answers" instead of hanging.
SITE="$1"; API=""; if [ $# -ge 3 ]; then API="$2"; SHA="$3"; else SHA="$2"; fi
fail() { echo "::error::$*"; exit 1; }

# Some hosts (e.g. Render with a root directory) only redeploy when the API folder changed, so the API must run the LAST commit that
# touched it, or any later one.
API_PATH="${API_PATH:-}"
if [ -z "$API_PATH" ]; then for d in server backend api; do [ -d "$d" ] && { API_PATH="$d"; break; }; done; fi
API_SHA="$SHA"
if [ -n "$API_PATH" ]; then
  API_SHA="$(gh api "repos/$GITHUB_REPOSITORY/commits?sha=$SHA&path=$API_PATH&per_page=1" --jq '.[0].sha // ""' 2>/dev/null)"; API_SHA="${API_SHA:-$SHA}"
fi
[ -n "${GITHUB_ENV:-}" ] && echo "EXPECT_COMMIT=$API_SHA" >> "$GITHUB_ENV"

# 1. API: /api/health reports the commit it runs. Free hosting sleeps, so the first call can take a minute.
if [ -n "$API" ]; then
  echo "Waiting for the API ($API) to run ${API_SHA:0:7} or later (pushed commit ${SHA:0:7}) ..."
  for i in $(seq 1 60); do
    body="$(curl -s -m 90 "$API/api/health")"
    got="$(printf '%s' "$body" | sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p')"
    if [ -z "$got" ]; then
      if printf '%s' "$body" | grep -q '"status"'; then
        echo "::warning::The API answers but /api/health reports no commit, so the running version cannot be verified (add a commit field to prove what is tested)."
        break
      fi
      echo "  [$i] API not answering yet"; sleep 15; [ "$i" = 60 ] && fail "API did not answer within ~15 minutes"; continue
    fi
    rel="$([ "$got" = "$API_SHA" ] && echo identical || gh api "repos/$GITHUB_REPOSITORY/compare/$API_SHA...$got" --jq .status 2>/dev/null)"
    if [ "$rel" = identical ] || [ "$rel" = ahead ]; then
      echo "API is running ${got:0:7}, which includes ${API_SHA:0:7}"
      [ -n "${GITHUB_ENV:-}" ] && echo "EXPECT_COMMIT=$got" >> "$GITHUB_ENV"
      break
    fi
    echo "  [$i] API reports ${got:0:7}"; sleep 15
    [ "$i" = 60 ] && fail "API did not reach commit ${API_SHA:0:7} within ~15 minutes (is auto-deploy on for this branch?)"
  done
fi

# 2. Website: hosts report a status or deployment on the commit. Ignore comment bots and GitHub Actions itself.
echo "Waiting for the website deployment of ${SHA:0:7} ..."
seen=0
for i in $(seq 1 40); do
  state="$(gh api "repos/$GITHUB_REPOSITORY/commits/$SHA/status" --jq '[.statuses[] | select((.context|test("comment";"i"))|not)] | .[0].state // ""' 2>/dev/null)"
  if [ -z "$state" ]; then
    for id in $(gh api "repos/$GITHUB_REPOSITORY/deployments?sha=$SHA" --jq '.[].id' 2>/dev/null); do
      # GitHub Actions records its own deployment for a job that has "environment:" (and keeps the failed ones of earlier attempts).
      # Those say nothing about the host, so skip them: only a record that does not point to an Actions run counts.
      row="$(gh api "repos/$GITHUB_REPOSITORY/deployments/$id/statuses" --jq '.[0] | "\(.state) \(.log_url // "")"' 2>/dev/null)"
      case "$row" in *"/actions/runs/"*) continue ;; esac
      state="${row%% *}"
    done
  fi
  [ -n "$state" ] && seen=1
  echo "  [$i] website deployment: ${state:-no signal}"
  [ "$state" = success ] && { echo "Website deployment finished"; break; }
  case "$state" in failure|error) fail "The website deployment of $SHA failed" ;; esac
  if [ "$seen" = 0 ] && [ "$i" -ge 12 ]; then
    echo "::warning::The host reports no deployment for this commit to GitHub; continuing once the site answers (cannot verify its version)."; break
  fi
  sleep 15
  [ "$i" = 40 ] && fail "no successful website deployment for $SHA within ~10 minutes"
done

# 3. Final check: the site answers.
curl -fsS -m 30 -o /dev/null --retry 5 --retry-delay 5 "$SITE" || fail "$SITE does not answer"
echo "Deploy confirmed."
