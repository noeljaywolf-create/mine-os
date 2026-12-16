#!/usr/bin/env bash
# Restore a backup into the running stack. DESTRUCTIVE for current database
# content: requires explicit confirmation. Usage: deploy/restore.sh <dump> --yes
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh
require_env_file

file="${1:-}"
[[ -f "$file" ]] || die "Usage: deploy/restore.sh <backup.dump> --yes"
[[ "${2:-}" == "--yes" ]] || die "Restore overwrites the live database. Re-run with --yes after verifying $file."

if [[ -f "$file.sha256" ]]; then
  log "Verifying checksum..."
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$(dirname "$file")" && sha256sum -c "$(basename "$file").sha256") || die "Checksum mismatch - refusing to restore a corrupt backup."
  else
    (cd "$(dirname "$file")" && shasum -a 256 -c "$(basename "$file").sha256") || die "Checksum mismatch - refusing to restore a corrupt backup."
  fi
else
  warn "No checksum file next to $file - integrity is unverified."
fi

db_user="$(env_value POSTGRES_USER mineos)"
db_name="$(env_value POSTGRES_DB mineos)"

log "Stopping application containers (database stays up)..."
compose stop api web

log "Recreating database $db_name..."
compose exec -T db psql -U "$db_user" -d postgres -v ON_ERROR_STOP=1 \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$db_name' AND pid <> pg_backend_pid();" \
  -c "DROP DATABASE IF EXISTS \"$db_name\";" \
  -c "CREATE DATABASE \"$db_name\" OWNER \"$db_user\";"

log "Restoring $file ..."
compose exec -T db pg_restore -U "$db_user" -d "$db_name" --no-owner --no-privileges < "$file" || warn "pg_restore reported warnings (exit $?) - verify data below."

log "Starting application..."
compose up -d api web
wait_for_ready 240 || die "Restored stack is not ready. Inspect: compose logs api db"

count="$(compose exec -T db psql -U "$db_user" -d "$db_name" -t -A -c 'SELECT count(*) FROM investigations;' | tr -d '[:space:]')"
log "Restore complete. investigations rows: $count"
log "Verify user acceptance: open the SPA, list investigations per site, read one record."
