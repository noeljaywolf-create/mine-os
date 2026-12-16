#!/usr/bin/env bash
# Roll back to the images tagged before an upgrade. Schema migrations are
# additive, so older code runs against the newer database without changes.
# Usage: deploy/rollback.sh [stamp]   (defaults to the last upgrade stamp)
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh
require_env_file

stamp="${1:-$(cat .last-rollback 2>/dev/null || true)}"
[[ -n "$stamp" ]] || die "No rollback stamp given or recorded (.last-rollback)."

api_image="$(env_value MINEOS_API_IMAGE mine-os-api:local)"
web_image="$(env_value MINEOS_WEB_IMAGE mine-os-web:local)"
api_rollback="${api_image%%:*}:rollback-$stamp"
web_rollback="${web_image%%:*}:rollback-$stamp"

docker image inspect "$api_rollback" >/dev/null 2>&1 || die "Rollback image $api_rollback not found."

log "Rolling back to $stamp..."
docker tag "$api_rollback" "$api_image"
docker tag "$web_rollback" "$web_image" 2>/dev/null || warn "Web rollback image missing; keeping current web image."
compose up -d --no-deps --force-recreate api web

wait_for_ready 180 || die "Rollback stack is not ready either. Inspect: compose logs api db"
log "Rollback to $stamp complete."
