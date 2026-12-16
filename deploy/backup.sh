#!/usr/bin/env bash
# Create a verified, compressed database backup with a SHA-256 checksum and
# retention pruning. Usage: deploy/backup.sh
# Off-host copy (recommended): sync $BACKUP_DIR to encrypted object storage.
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh
require_env_file

mkdir -p "$BACKUP_DIR"
stamp="$(timestamp)"
file="$BACKUP_DIR/mineos-$stamp.dump"
db_user="$(env_value POSTGRES_USER mineos)"
db_name="$(env_value POSTGRES_DB mineos)"

log "Dumping database $db_name to $file ..."
compose exec -T db pg_dump -U "$db_user" -d "$db_name" -Fc --no-owner --no-privileges > "$file"
[[ -s "$file" ]] || die "Backup file is empty - dump failed."

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BACKUP_DIR" && sha256sum "$(basename "$file")" > "$(basename "$file").sha256")
else
  (cd "$BACKUP_DIR" && shasum -a 256 "$(basename "$file")" > "$(basename "$file").sha256")
fi
log "Backup written ($(du -h "$file" | cut -f1)) with checksum."

retention="${MINEOS_BACKUP_RETENTION:-30}"
mapfile -t old < <(ls -1t "$BACKUP_DIR"/mineos-*.dump 2>/dev/null | tail -n "+$((retention + 1))")
for f in "${old[@]:-}"; do
  [[ -n "$f" ]] || continue
  rm -f "$f" "$f.sha256"
  log "Pruned old backup: $(basename "$f")"
done
log "Retention: keeping the newest $retention backups."
