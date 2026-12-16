# Backup & Disaster Recovery (Production Package)

_Drill executed 2026-12-16 against the production Compose stack: backup via
`deploy/backup.sh`, then `deploy/restore.sh <dump> --yes`. Full generic
procedure: `docs/operations/BACKUP-DR.md`._

## 1. What is backed up

| Item | Method | Notes |
|---|---|---|
| Database (investigations, audit, telemetry, devices, outbox, idempotency) | `pg_dump -Fc` via `deploy/backup.sh` | Includes all operational records |
| `.env.production` (credentials) | Manual | Store in the password manager / sealed secret; never in the backup dump |
| Backups themselves | Off-host encrypted storage | Recommended: object storage with server-side encryption |

## 2. Drill results (production stack, Docker Compose)

1. `deploy/backup.sh` → dump + SHA-256 checksum (16 KB compressed for drill data).
2. Created a record **after** the backup.
3. `deploy/restore.sh <dump> --yes` → checksum OK → API/web stopped → DB dropped and recreated → `pg_restore` → stack restarted → **`/ready` 200** → post-backup record gone, pre-backup record intact → investigators rows: 1.
4. Post-restore write (status transition) succeeded.

RTO observed ≈ 1–3 minutes end-to-end including container restarts (DB is small;
scales with database size and disk speed). RPO = time since the last backup
(hourly → ≤ 1h; nightly → ≤ 24h). PITR (near-zero RPO) requires WAL archiving
or a managed Postgres service — see `docs/operations/BACKUP-DR.md` §4.

## 3. Scheduling (host cron)

```cron
# Hourly backup, nightly retention is handled inside the script (default 30 kept)
0 * * * * cd /opt/mineos && MINEOS_BACKUP_DIR=/srv/mineos-backups deploy/backup.sh >> /var/log/mineos-backup.log 2>&1
# Daily retention job for telemetry
15 2 * * * cd /opt/mineos && docker compose --env-file .env.production -f docker-compose.production.yml exec -T api node dist/retention.js
```

Then sync `/srv/mineos-backups` off-host (rclone/rsync to encrypted storage).

## 4. Failure scenarios

| Scenario | Recovery |
|---|---|
| Application crash | `restart: unless-stopped` restarts it; state is in the DB (verified). |
| Database restart | API reconnects automatically (~3 s observed); data intact. |
| Server power loss | Volumes persist; containers restart on boot; outbox resumes after lease expiry. |
| Disk failure | New server → install → `restore.sh` latest verified backup → verify → resume. |
| Corrupted DB | Stop stack, preserve the corrupted volume copy, restore latest verified dump, reconcile against the audit log. |
| Bad upgrade | `deploy/rollback.sh <stamp>` (images tagged automatically by `upgrade.sh`); migrations are additive. |
| Lost `.env.production` | Restore from secret storage. Without it the existing DB volume is inaccessible (`install.sh` refuses to guess credentials). |
