#!/usr/bin/env bash
# Back up uploaded files and the database.
#   scripts/backup.sh | list | restore <timestamp>   (restore covers uploads; DB restore is project-specific)
# Configure in config/project.env: UPLOADS_DIR, DB_DUMP_CMD, BACKUP_KEEP
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

case "${1:-create}" in
  list) ls -1 "$ROOT/backups" | grep -v '^\.gitkeep$' || echo "(no backups)"; exit 0 ;;
  restore)
    [ -n "${2:-}" ] || die "usage: scripts/backup.sh restore <timestamp>"
    f="$ROOT/backups/$2/uploads.tar.gz"; [ -f "$f" ] || die "no uploads archive in backups/$2"
    [ -n "${UPLOADS_DIR:-}" ] || die "UPLOADS_DIR not set"
    mkdir -p "$CODE_DIR/$UPLOADS_DIR" && tar -xzf "$f" -C "$CODE_DIR" && ok "uploads restored"; exit 0 ;;
esac

require_project
TS="$(date +%Y%m%d-%H%M%S)"; OUT="$ROOT/backups/$TS"; mkdir -p "$OUT"
if [ -n "${UPLOADS_DIR:-}" ] && [ -d "$CODE_DIR/$UPLOADS_DIR" ]; then
  tar -czf "$OUT/uploads.tar.gz" -C "$CODE_DIR" "$UPLOADS_DIR" && ok "uploads -> backups/$TS/uploads.tar.gz"
else warn "UPLOADS_DIR not set or missing: skipping files"; fi
if [ -n "${DB_DUMP_CMD:-}" ]; then
  bash -c "$DB_DUMP_CMD" | gzip > "$OUT/database.dump.gz" && ok "database -> backups/$TS/database.dump.gz" || warn "database dump failed"
else warn "DB_DUMP_CMD not set: skipping database"; fi
git -C "$CODE_DIR" rev-parse HEAD > "$OUT/code-commit.txt" 2>/dev/null
[ -e "$OUT/uploads.tar.gz" ] || [ -e "$OUT/database.dump.gz" ] || warn "nothing was backed up. Configure UPLOADS_DIR / DB_DUMP_CMD"
# retention: keep only the newest BACKUP_KEEP timestamped backups (previous-project-* moves are never pruned)
ls -1d "$ROOT"/backups/2*/ 2>/dev/null | sort | head -n -"$BACKUP_KEEP" | while read -r d; do rm -r -- "$d"; done
ok "Backup $TS complete"
