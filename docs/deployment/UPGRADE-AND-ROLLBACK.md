# Upgrade & Rollback

_Executed 2026-12-16 on the production stack: `deploy/upgrade.sh` then
`deploy/rollback.sh <stamp>`. Both completed with `/ready` green afterwards._

## Procedure

### Upgrade
1. Take/confirm a backup (`upgrade.sh` does it automatically; `--skip-backup` exists but is discouraged).
2. `deploy/upgrade.sh`
   - tags current `api`/`web` images as `rollback-<UTC stamp>` (recorded in `.last-rollback`);
   - builds the new images;
   - applies additive migrations via a one-off API container;
   - recreates API and web, waits for `/ready`;
   - on failure, automatically runs `rollback.sh <stamp>`.
3. Verify: SPA loads, sign in, list/create/read an investigation, `/ready` 200, check `docker compose ps`.

### Rollback
`deploy/rollback.sh [stamp]` (defaults to `.last-rollback`) retags the saved images and recreates API/web, then waits for readiness. The database is not reverted: migrations are additive, and the previous code ignores new tables/columns. Never roll back the database destructively while newer code may still write.

### Schema policy
`db/schema.sql` uses `CREATE ... IF NOT EXISTS` only. A release that needs a destructive change must ship its own reviewed, tested migration with an explicit data-preservation plan.

### Maintenance window
Minutes for this stack (image build is the slow part; pre-building on a staging host shortens it). Stop-and-upgrade is acceptable for a single-site deployment; scale API to 0/1 during migration if multiple instances run.

## Evidence

| Step | Result |
|---|---|
| `upgrade.sh` (backup → tag → build → migrate → recreate → ready) | PASS, ready at http://127.0.0.1:18080 |
| `rollback.sh 20261216T112042Z` | PASS, images retagged, ready |
| Data after upgrade+rollback | Record intact (`Production drill record`, planning v2) |
| Uninstall → reinstall (data preserved) | PASS, same record present afterwards |
