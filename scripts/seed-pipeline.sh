#!/usr/bin/env bash
# Create the project's GitHub pipeline (.github/workflows/pipeline.yml + .github/ci/*.sh) from templates/pipeline.yml.
# WHAT the project needs on GitHub's empty machine (runtime, databases, system packages, secrets) is decided by Claude during
# onboarding (CI_* settings in config/generated.env). This script only renders that decision. Skipped when the project
# already has its own workflows.      scripts/seed-pipeline.sh [--force]
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_project
FORCE=0; [ "${1:-}" = "--force" ] && FORCE=1
W="$CODE_DIR/.github/workflows"
if ls "$W"/*.yml "$W"/*.yaml >/dev/null 2>&1 && [ ! -f "$W/pipeline.yml" ] && [ "$FORCE" = 0 ]; then
  warn "The project already has its own GitHub workflows: left untouched (see scripts/project-report.sh)."; exit 0
fi
MAIN="$(git -C "$CODE_DIR" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')"; MAIN="${MAIN:-${BRANCH:-main}}"
mkdir -p "$W" "$CODE_DIR/.github/ci"
HEALTH_URL="http://127.0.0.1:${PORT}${HEALTH_PATH}"
sed -e "s#__STAGING__#$STAGING_BRANCH#g" -e "s#__MAIN__#$MAIN#g" -e "s#__TESTS_DIR__#$TESTS_SUBDIR#g" \
    -e "s#__HEALTH_URL__#$HEALTH_URL#g" -e "s#__BASE_URL__#http://127.0.0.1:$PORT#g" -e "s#__HEALTH_PATH__#$HEALTH_PATH#g" \
    "$ROOT/templates/pipeline.yml" > "$W/pipeline.yml"

# Render Claude's CI decisions: runtime setup, service containers, system packages, secrets
CI_RUNTIME="${CI_RUNTIME:-}" CI_RUNTIME_VERSION="${CI_RUNTIME_VERSION:-}" CI_SERVICES="${CI_SERVICES:-}" \
CI_APT="${CI_APT:-}" CI_SECRETS="${CI_SECRETS:-}" CI_ENV="${CI_ENV:-}" START_CMD="${START_CMD:-}" \
python3 - "$W/pipeline.yml" <<'PY'
import os, re, sys
p = sys.argv[1]; s = open(p).read()
rt  = os.environ["CI_RUNTIME"].strip().lower(); ver = os.environ["CI_RUNTIME_VERSION"].strip()
spec = os.environ["CI_SERVICES"].strip(); apt = os.environ["CI_APT"].strip(); secrets = os.environ["CI_SECRETS"].split()
start = os.environ["START_CMD"]
ci_env = [x for x in os.environ["CI_ENV"].split() if "=" in x]   # NAME=value pairs: NON-secret test values

# fallback when Claude gave no CI_SERVICES: infer from the start command
if not spec:
    parts = []
    for tool, name, dflt in (("mongod", "mongo", 27017), ("redis-server", "redis", 6379), ("postgres", "postgres", 5432), ("mysqld", "mysql", 3306)):
        if tool in start:
            m = re.search(tool + r".*?--port[ =]+(\d+)", start); parts.append(f"{name}:{m.group(1) if m else dflt}")
    spec = ",".join(parts)

DEFS = {  # name: (image, container port, env, health command)
  "mongo":    ("mongo:7", 27017, {}, None),
  "redis":    ("redis:7", 6379, {}, "redis-cli ping"),
  "postgres": ("postgres:16", 5432, {"POSTGRES_PASSWORD": "postgres"}, "pg_isready -U postgres"),
  "mysql":    ("mysql:8", 3306, {"MYSQL_ROOT_PASSWORD": "root", "MYSQL_DATABASE": "app"}, "mysqladmin ping -h 127.0.0.1 -proot"),
  "mariadb":  ("mariadb:11", 3306, {"MARIADB_ROOT_PASSWORD": "root", "MARIADB_DATABASE": "app"}, "healthcheck.sh --connect --innodb_initialized"),
  "rabbitmq": ("rabbitmq:3", 5672, {}, None),
}
svc = []
for item in [x for x in spec.split(",") if x.strip()]:
    name, _, port = item.strip().partition(":"); name = name.lower()
    if name not in DEFS: print(f"! unknown service '{name}' ignored (supported: {', '.join(DEFS)})", file=sys.stderr); continue
    image, cport, env, health = DEFS[name]; port = re.sub(r"\D", "", port) or str(cport)
    t = [f"      {name}:", f"        image: {image}"]
    if env: t += ["        env:"] + [f"          {k}: {v}" for k, v in env.items()]
    t += [f'        ports: ["{port}:{cport}"]']
    if health: t += ["        options: >-", f'          --health-cmd "{health}" --health-interval 5s --health-timeout 5s --health-retries 12']
    svc.append("\n".join(t))
s = s.replace("    # __SERVICES__\n", ("    services:\n" + "\n".join(svc) + "\n") if svc else "")

V = {"python": ("actions/setup-python@v5", "python-version", ver or "3.x"), "java": ("actions/setup-java@v4", "java-version", ver or "21"),
     "go": ("actions/setup-go@v5", "go-version", ver or "stable"), "dotnet": ("actions/setup-dotnet@v4", "dotnet-version", ver or "8.x"),
     "ruby": ("ruby/setup-ruby@v1", "ruby-version", ver or "ruby"), "php": ("shivammathur/setup-php@v2", "php-version", ver or "8.3")}
steps = []
if rt == "node" and ver and ver != "22":
    steps += ["      - uses: actions/setup-node@v4", f'        with: {{ node-version: "{ver}" }}']
elif rt in V:
    act, key, v = V[rt]; extra = ", distribution: temurin" if rt == "java" else ""
    steps += [f"      - uses: {act}", f'        with: {{ {key}: "{v}"{extra} }}']
if apt: steps += ["      - name: System packages", f"        run: sudo apt-get update && sudo apt-get install -y {apt}"]
s = s.replace("      # __RUNTIME_SETUP__\n", ("\n".join(steps) + "\n") if steps else "")
s = s.replace("      # __SECRETS__\n", "".join(f"      {n}: ${{{{ secrets.{n} }}}}\n" for n in secrets))
s = s.replace("      # __CI_ENV__\n", "".join('      %s: "%s"\n' % tuple(kv.split("=", 1)) for kv in ci_env))
open(p, "w").write(s)
print("CI profile: runtime=%s%s services=%s apt=%s secrets=%s" % (rt or "(unspecified)", " " + ver if ver else "", spec or "none", apt or "none", " ".join(secrets) or "none"))
PY

# the SAME quality checks we run locally, shipped into the project so GitHub runs them too
cp "$ROOT/scripts/test-integrity.sh" "$CODE_DIR/.github/ci/integrity.sh"
cp "$ROOT/scripts/security-check.sh" "$CODE_DIR/.github/ci/security.sh"
cp "$ROOT/scripts/select-tests.js" "$CODE_DIR/.github/ci/select-tests.js"   # the integrity check reads the code's real imports with it
cp "$ROOT/templates/ci/wait-deploy.sh" "$ROOT/templates/ci/summary.sh" "$CODE_DIR/.github/ci/"
chmod +x "$CODE_DIR"/.github/ci/*.sh
cat > "$CODE_DIR/.github/ci/lib.sh" <<'LIBEOF'
# minimal helpers so the shared check scripts run on GitHub (generated by scripts/seed-pipeline.sh)
CODE_DIR="${CODE_DIR:-$PWD}"
info() { printf '==> %s\n' "$*"; }
ok()   { printf 'OK  %s\n' "$*"; }
warn() { printf '!   %s\n' "$*" >&2; }
die()  { printf 'FAIL %s\n' "$*" >&2; exit 1; }
require_project() { :; }
LIBEOF
# commands go into script files (no YAML quoting problems)
printf '#!/usr/bin/env bash\nset -e\n%s\n' "${INSTALL_CMD:-true}" > "$CODE_DIR/.github/ci/install.sh"
printf '#!/usr/bin/env bash\nset -e\n%s\n' "${START_CMD:-npm start}" > "$CODE_DIR/.github/ci/start.sh"
if [ -n "${UNIT_TEST_CMD:-}" ]; then printf '#!/usr/bin/env bash\nset -e\n%s\n' "$UNIT_TEST_CMD" > "$CODE_DIR/.github/ci/unit.sh"
else printf '#!/usr/bin/env bash\necho "no unit tests configured"\n' > "$CODE_DIR/.github/ci/unit.sh"; fi
ok "Pipeline written: .github/workflows/pipeline.yml (staging branch '$STAGING_BRANCH', release branch '$MAIN')"
echo "   Hosting: to test your real staging/live sites, run:  scripts/connect-hosting.sh --staging <url> [--staging-api <url>] --live <url> [--live-api <url>]"
if [ -n "${CI_SECRETS:-}" ]; then
  echo "   ACTION FOR YOU: add these as GitHub Secrets (repo Settings > Secrets and variables > Actions): ${CI_SECRETS}"
fi
