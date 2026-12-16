#!/usr/bin/env bash
# Upgrade MINE OS safely: automatic pre-upgrade backup, current images tagged
# for rollback, additive migration, health verification, auto-rollback on
# failure. Usage: deploy/upgrade.sh [--skip-backup]
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh
require_env_file

skip_backup=0
[[ "${1:-}" == "--skip-backup" ]] && skip_backup=1

compose ps --status running | grep -q api || die "The MINE OS stack is not running. Use deploy/install.sh for a fresh install."

stamp="$(timestamp)"
if (( skip_backup == 0 )); then
  log "Taking a pre-upgrade backup..."
  bash "$ROOT_DIR/deploy/backup.sh"
else
  warn "Skipping the pre-upgrade backup by request. Rollback after a failed migration may lose data!"
fi

log "Tagging current images for rollback ($stamp)..."
api_image="$(env_value MINEOS_API_IMAGE mine-os-api:local)"
web_image="$(env_value MINEOS_WEB_IMAGE mine-os-web:local)"
docker tag "$api_image" "${api_image%%:*}:rollback-$stamp" 2>/dev/null || true
docker tag "$web_image" "${web_image%%:*}:rollback-$stamp" 2>/dev/null || true
printf '%s' "$stamp" > .last-rollback

log "Building the new images..."
compose build

log "Applying database migrations (additive; old code ignores new objects)..."
compose run --rm --no-deps api sh -c "node dist/migrate.js"

log "Recreating API and web containers..."
compose up -d --no-deps api web

if wait_for_ready 240; then
  log "Upgrade to $stamp complete. Rollback if needed: deploy/rollback.sh $stamp"
else
  warn "Upgrade unhealthy - rolling back to $stamp..."
  bash "$ROOT_DIR/deploy/rollback.sh" "$stamp"
  die "Upgrade failed and was rolled back. Check logs: compose logs api"
fi
