#!/usr/bin/env bash
# P2: ask the read-only model to PROPOSE the project's test-data definition (PostgreSQL or MongoDB only), as JSON values.
# The model never writes helper code: `aidev helpers-render` validates the JSON and writes helpers/data.js deterministically.
# Nothing here is trusted or active: a human reviews it with `aidev onboard-review` and approves it with `aidev approve onboarding`,
# and the helpers are then validated against a task-owned database in every preflight. Failures here are never fatal.
#   scripts/onboard-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
GEN="$ROOT/config/generated.env"
[ -f "$GEN" ] || exit 0
START="$(grep '^START_CMD=' "$GEN" | head -1)"
ENGINE=""; echo "$START" | grep -Eq 'pg_ctl|postgres|initdb' && ENGINE=postgres; echo "$START" | grep -Eq 'mongod' && ENGINE=mongo
if [ -z "$ENGINE" ]; then info "Test helpers: the start command does not start PostgreSQL or MongoDB: no database helpers proposed (see docs/ONBOARDING.md)"; exit 0; fi
command -v claude >/dev/null || { warn "Test helpers: Claude CLI not found; write .aidev/onboarding/helpers-proposal.json yourself (docs/ONBOARDING.md)"; exit 0; }
OUT="$ROOT/.aidev/onboarding"; mkdir -p "$OUT"; PROP="$OUT/helpers-proposal.json"
PROMPT="You are looking at a project whose test database engine is $ENGINE. Read the code (models, schema, migrations, seed files) and answer with ONE JSON object and nothing else:
{\"engine\":\"$ENGINE\",\"database\":\"<database name the app uses>\",\"collection\":\"<the table (postgres) or collection (mongo) that holds USERS>\",\"keyField\":\"<the column/field holding the user's email>\",\"markers\":[\"aidev-%\",\"%@example.test\"],\"seed\":[{\"<keyField>\":\"aidev-seed-1@example.test\",\"<other required column>\":\"<plain value>\"}]}
Rules: identifiers are plain letters/digits/underscore. markers may ONLY be chosen from: aidev-%, %@example.test, %@test.test. Every seed row's key must match a marker. No hosts, URLs, passwords, tokens or secrets anywhere. Give at most 3 seed rows with only the columns that are required (NOT NULL). If you cannot tell, answer {\"unknown\":true}."
ANS="$(cd "$CODE_DIR" && env -u TEST_USER_EMAIL -u TEST_USER_PASSWORD -u TEST_USER2_EMAIL -u TEST_USER2_PASSWORD -u TEST_API_TOKEN -u DB_URI -u GH_TOKEN -u GITHUB_TOKEN timeout 300 claude -p "$PROMPT" --allowedTools "Read,Glob,Grep" --disallowedTools "Read(**/.env)" "Read(**/.env.*)" "Read(**/*.pem)" "Read(**/*.key)" --max-turns 20 2>/dev/null)" || true
JSON="$(printf '%s\n' "$ANS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=s.match(/\{[\s\S]*\}/);try{const j=JSON.parse(m[0]);process.stdout.write(JSON.stringify(j))}catch(e){process.exit(1)}})' 2>/dev/null)" || JSON=""
if [ -z "$JSON" ] || printf '%s' "$JSON" | grep -q '"unknown"'; then warn "Test helpers: no usable proposal. Describe the users table yourself: docs/ONBOARDING.md"; exit 0; fi
printf '%s\n' "$JSON" > "$PROP"
if node "$ROOT/scripts/aidev.js" helpers-render --file "$PROP" 2>&1 | sed 's/^/     /'; [ "${PIPESTATUS[0]}" = 0 ]; then ok "Test helpers rendered (unapproved): review them with  node scripts/aidev.js onboard-review"; else warn "Test helpers: the proposal was rejected; nothing was installed. Fix $PROP and run: node scripts/aidev.js helpers-render --file $PROP"; fi
exit 0
