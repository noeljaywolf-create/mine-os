# MINE OS — Backup, Restore & Disaster Recovery

_Backup strategy is implemented; the restore drill below was executed and
measured on 2026-12-16 (Postgres 16, this workstation). Point-in-time
recovery is documented but not enabled (requires WAL archiving in the
managed/self-hosted cluster)._

## 1. Backup strategy

- **Tool**: `scripts/db-backup.mjs` (`pg_dump -Fc`, compressed custom format)
  plus a SHA-256 checksum file per backup for integrity verification.
- **Schedule**: cron/Task Scheduler, e.g. hourly incrementals are NOT
  supported by pg_dump alone; recommended: full dump every hour for small
  operational DBs (< a few GB), nightly at minimum, plus one before every
  release migration:
  `0 * * * * DATABASE_URL=... node scripts/db-backup.mjs --out /backups/mineos`
- **Retention**: keep hourly 48h, nightly 30 days, monthly 12 months
  (adjust to the site's records-retention policy). Audit and investigation
  history is soft-deleted only, so backups are the last line for accidental
  loss.
- **Encryption**: dumps contain operational data. Store only on encrypted
  volumes or encrypt before storing (`age`/`openssl enc`/KMS). Keys must live
  in the secret manager, never beside the backups.
- **Off-host copy**: ship to object storage in another failure domain
  (S3/GCS/Azure Blob with server-side encryption and object lock if possible).
- **Integrity check**: after each dump, `sha256sum -c <file>.sha256`;
  weekly, restore the latest backup into a scratch instance (drill).

## 2. Recovery objectives

| Objective | Value with this design | Notes |
|---|---|---|
| RPO (data loss window) | = backup interval (e.g. ≤ 1h with hourly dumps) | Near-zero RPO requires PITR (§4). |
| RTO (service recovery) | restore time + app start; measured **≈ 6 s** for the drill database | Scales with database size and storage speed; re-measure per site. |

## 3. Restore procedure (verified drill)

Executed: seeded API data → `pg_dump -Fc` → restored into an isolated
Postgres container → API started against the restored DB → records read →
a post-restore write succeeded.

```bash
# 1) Stop writers (scale API to zero) or put it in maintenance.
# 2) Verify the backup integrity.
sha256sum -c mineos-<stamp>.dump.sha256
# 3) Restore into a NEW database (never over the live one during a drill).
createdb mineos_restored
pg_restore -d mineos_restored --no-owner --no-privileges mineos-<stamp>.dump
# 4) Point the API at it and verify.
DATABASE_URL=postgres://.../mineos_restored npm run dev --workspace=@mine-os/api
curl http://localhost:8787/ready        # expect storeReachable:true
# 5) Verify data: list investigations per site; read a known record; do a
#    versioned transition; confirm the audit log gained an entry.
# 6) Switch over: rename databases or update DATABASE_URL, restart API.
```

**Windows/PowerShell caution (found during the drill):** `pg_dump ... > file`
via PowerShell corrupts the dump (UTF-16 re-encoding → `pg_restore: input file
does not appear to be a valid archive`). Dump inside the container then
`docker cp`, or use `cmd /c "pg_dump ... > file"`, or the provided script
(which streams binary output without shell re-encoding).

**Drill results (2026-12-16):** backup 1.0 s (14 KB compressed, tiny dataset);
restore 2.9 s; API verified against restored DB with a successful write;
end-to-end RTO ≈ 6 s; zero committed rows lost (RPO = 0 at the drill point).

## 4. Point-in-time recovery (PITR) — requires infrastructure

For near-zero RPO, enable continuous WAL archiving:

```conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/%f && cp %p /archive/%f'
```

Restore with `restore_command` + `recovery_target_time` in
`postgresql.conf`/`recovery.signal` up to the failure point, then validate as
in §3. Managed Postgres (RDS/Cloud SQL/Azure) provides this natively with
automated backups and one-click PITR — **recommended for production**.
This has not been executed here (no WAL archive configured in the drill).

## 5. Migration recovery

- Migrations are additive and idempotent (`CREATE ... IF NOT EXISTS`); a
  failed migration leaves prior objects intact (each statement is atomic).
- Never run destructive DDL ad hoc. For a schema change: backup first
  (§1), apply during a maintenance window, verify, keep the previous API
  image tagged for rollback (old code ignores new tables/columns).
- Interrupted deployment: the API is stateless; redeploy the last good tag.
  Outbox rows are durable, so pending Temporal starts resume after restart
  (lease-expiry reclaim) with no manual intervention.

## 6. Corruption / incomplete operations

- Optimistic locking + transactions prevent partial writes at the source.
- If corruption is suspected: stop the API, take a forensic dump of the
  corrupted DB, restore the newest verified backup into a new instance,
  reconcile against audit_log (append-only) for the gap, then switch over.
- The audit trail is append-only by application convention; in production,
  revoke UPDATE/DELETE on audit_log from the application role so it is
  enforced by the database, not just the code.
