#!/usr/bin/env bash
# Remove the MINE OS stack. Data is preserved unless --purge-data is given.
# Usage: deploy/uninstall.sh [--purge-data] [--purge-images]
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh

purge_data=0
purge_images=0
for arg in "$@"; do
  case "$arg" in
    --purge-data) purge_data=1 ;;
    --purge-images) purge_images=1 ;;
    *) die "Unknown option: $arg (allowed: --purge-data --purge-images)" ;;
  esac
done

if [[ -f "$ENV_FILE" ]]; then
  compose down --remove-orphans || docker compose -f "$COMPOSE_FILE" down --remove-orphans
else
  docker compose -f "$COMPOSE_FILE" down --remove-orphans
fi

if (( purge_data == 1 )); then
  warn "Deleting persistent data volume mineos_pgdata (this destroys all MINE OS data)..."
  docker volume rm mineos_pgdata 2>/dev/null || true
  log "Data volume removed."
else
  log "Data volume 'mineos_pgdata' preserved. Backups in $BACKUP_DIR are untouched."
  log "Re-run with --purge-data to delete the database volume."
fi

if (( purge_images == 1 )); then
  docker image rm mine-os-api:local mine-os-web:local 2>/dev/null || true
  log "Local MINE OS images removed."
fi

log "Uninstall complete."
