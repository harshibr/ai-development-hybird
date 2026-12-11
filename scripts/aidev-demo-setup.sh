#!/usr/bin/env bash
# Create the disposable MERN demo project as a LOCAL git repo (no GitHub, no network remote) and print its path.
#   scripts/aidev-demo-setup.sh [target-dir]      default: <repo>/.aidev/demo/mern-todo.git  (bare "origin" the workshop clones from)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$ROOT/.aidev/demo/mern-todo.git}"
[ -e "$OUT" ] && { echo "already exists: $OUT (delete it first to recreate)" >&2; exit 1; }
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
cp -r "$ROOT/examples/mern-todo/." "$W/"
git -C "$W" init -q -b main
git -C "$W" -c user.name=demo -c user.email=demo@example.test add -A
git -C "$W" -c user.name=demo -c user.email=demo@example.test commit -q -m "mern-todo demo: initial version"
mkdir -p "$(dirname "$OUT")"; git clone -q --bare "$W" "$OUT"
echo "$OUT"
