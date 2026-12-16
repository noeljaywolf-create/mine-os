#!/usr/bin/env bash
# Shared helpers for the MINE OS deployment scripts. Source, do not execute.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${MINEOS_ENV_FILE:-$ROOT_DIR/.env.production}"
COMPOSE_FILE="$ROOT_DIR/docker-compose.production.yml"
BACKUP_DIR="${MINEOS_BACKUP_DIR:-$ROOT_DIR/backups}"

log()  { printf '\033[36m[mineos]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[mineos] WARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[mineos] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

require_env_file() {
  [[ -f "$ENV_FILE" ]] || die "Missing $ENV_FILE. Run deploy/install.sh first (or copy .env.production.example)."
}

compose() {
  docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

env_value() {
  # Read KEY=VALUE from the env file without exporting the whole file.
  local key="$1" fallback="${2:-}"
  local value
  value="$(grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  value="${value%\"}"; value="${value#\"}"
  printf '%s' "${value:-$fallback}"
}

http_port() { env_value MINEOS_HTTP_PORT 8080; }

wait_for_ready() {
  local timeout="${1:-180}" base="http://127.0.0.1:$(http_port)"
  log "Waiting for MINE OS to become ready at $base (timeout ${timeout}s)..."
  local waited=0
  until curl -fsS "$base/api/ready" >/dev/null 2>&1; do
    (( waited += 3 ))
    if (( waited >= timeout )); then
      compose ps || true
      compose logs --tail 50 api || true
      return 1
    fi
    sleep 3
  done
  log "MINE OS is ready: $base"
}

check_required_commands() {
  local missing=()
  for cmd in "$@"; do command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd"); done
  ((${#missing[@]} == 0)) || die "Missing required commands: ${missing[*]}"
}

timestamp() { date -u +%Y%m%dT%H%M%SZ; }
