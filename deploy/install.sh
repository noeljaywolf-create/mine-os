#!/usr/bin/env bash
# MINE OS installer for an on-premises Linux server.
# Repeatable and non-destructive: existing .env.production, data volumes and
# backups are never overwritten. Re-running it upgrades containers in place.
set -euo pipefail
cd "$(dirname "$0")/.."
source deploy/_common.sh

log "MINE OS install starting in $ROOT_DIR"

# ---------------------------------------------------------------- host checks
if [[ "$(uname -s)" != "Linux" && "${MINEOS_SKIP_OS_CHECK:-0}" != "1" ]]; then
  die "This installer targets Linux servers. Set MINEOS_SKIP_OS_CHECK=1 only for packaging tests."
fi
arch="$(uname -m)"
[[ "$arch" == "x86_64" || "$arch" == "aarch64" || "$arch" == "arm64" ]] || die "Unsupported CPU architecture: $arch (need x86_64/aarch64)."

check_required_commands docker openssl curl
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose)."
docker info >/dev/null 2>&1 || die "Docker daemon is not reachable for this user."

if [[ -r /proc/meminfo ]]; then
  mem_gb=$(( $(awk '/MemTotal/ {print $2}' /proc/meminfo) / 1024 / 1024 ))
  (( mem_gb >= 4 )) || die "At least 4 GB RAM is required (found ${mem_gb} GB). See docs/deployment/SERVER-SIZING.md."
  log "RAM: ${mem_gb} GB"
fi
avail_gb=$(df -P "$ROOT_DIR" | awk 'NR==2 {print int($4/1024/1024)}')
(( avail_gb >= 10 )) || die "At least 10 GB free disk is required (found ${avail_gb} GB)."
log "Free disk: ${avail_gb} GB"

port="$(http_port)"
if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${port}$"; then
  die "Port $port is already in use. Change MINEOS_HTTP_PORT in $ENV_FILE."
fi

# ------------------------------------------------------------ configuration
volume_exists=0
docker volume inspect mineos_pgdata >/dev/null 2>&1 && volume_exists=1

if [[ -f "$ENV_FILE" ]]; then
  log "Keeping existing $ENV_FILE (not overwritten)."
elif (( volume_exists == 1 )); then
  die "Database volume 'mineos_pgdata' exists but $ENV_FILE is missing. Restore the original env file/credentials first; refusing to guess database credentials."
else
  log "Creating $ENV_FILE from the template with generated secrets."
  cp .env.production.example "$ENV_FILE"
  pg_pass="$(openssl rand -hex 24)"
  admin_key="$(openssl rand -hex 24)"
  sed -i "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=${pg_pass}|" "$ENV_FILE"
  api_keys="[{\"id\":\"admin\",\"key\":\"${admin_key}\",\"role\":\"admin\",\"sites\":[]}]"
  sed -i "s|^MINEOS_API_KEYS_JSON=.*|MINEOS_API_KEYS_JSON='${api_keys}'|" "$ENV_FILE"
  printf '\n\033[33mGENERATED ADMIN API KEY (store in your password manager now):\033[0m %s\n\n' "$admin_key"
fi
chmod 600 "$ENV_FILE"

# Monitoring scrape token (optional profile) reuses the first admin key.
mkdir -p deploy/monitoring
if [[ ! -f deploy/monitoring/api-token ]]; then
  node_key="$(grep -oE '"key":"[^"]+"' "$ENV_FILE" | head -n1 | cut -d'"' -f4 || true)"
  if [[ -n "$node_key" ]]; then
    printf '%s' "$node_key" > deploy/monitoring/api-token
    chmod 600 deploy/monitoring/api-token
  fi
fi

# ------------------------------------------------------------------ install
log "Building images (this can take several minutes)..."
compose build

log "Starting services (database migration runs automatically before the API starts)..."
compose up -d

wait_for_ready 240 || die "Stack did not become ready. Inspect: compose logs api db"

mkdir -p "$BACKUP_DIR"
log "Installation complete."
log "Open http://<server-ip>:$(http_port)/ on the site network."
log "Investigation sign-in: paste the admin API key from $ENV_FILE (or configure OIDC)."
log "Next: verify backup/restore (deploy/backup.sh) and complete docs/deployment/SITE-COMMISSIONING-CHECKLIST.md."
