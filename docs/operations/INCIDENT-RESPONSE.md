# Incident Response

_Practical procedures for MINE OS operators. Complements `RUNBOOK.md`
(monitoring/alerting) and `BACKUP-DR.md` (recovery). In a life-safety event,
site emergency procedures always take precedence over software procedures._

## Severity

| Sev | Definition | Examples | Response |
|---|---|---|---|
| 1 | Safety, data loss/corruption, or unauthorized control | Cross-site data exposure, command sent to wrong device, DB corrupted | Immediate: disable control (Governance → Read-only), notify site management, preserve logs |
| 2 | Platform down or degraded for all users | API not ready, DB down, disk full | On-call fix within the agreed SLA |
| 3 | Partial degradation | One gateway down, slow requests, backup failing | Fix during the shift/day |
| 4 | Cosmetic / question | UI glitch, docs | Backlog |

## First 10 minutes (any incident)
1. Confirm impact: is SPA reachable, is `/ready` 200, is control mode read-only?
2. If any doubt about control safety: **disable read & control** (Governance) and set Test mode.
3. Note the time, what changed (deployment? gateway? power?), and the requestIds of failing operations.
4. Open `docker compose ps` and check `/ready`; do not restart blindly if data corruption is suspected.
5. Record status updates every 30 minutes until mitigated.

## Playbooks

### Database unavailable (Sev 2)
`/ready` → 503, `storeReachable:false`.
- Check `docker compose ps db` and disk (`df -h`).
- Restart the db container; verify `/ready` recovers (measured ~3 s with a warm API).
- If Postgres will not start: inspect logs; if the volume is suspect, stop the stack, do NOT delete the volume, and follow `BACKUP-DR.md` restore into a new instance.

### API failing (Sev 2)
- Check `docker compose logs api --tail 100`; correlate by requestId.
- OOM or crash-loop → check `docker stats`; rollback with `deploy/rollback.sh <stamp>` if a release just happened.
- 401 storm → IdP/JWKS issue: check OIDC settings; the JWKS reloads on unknown kid automatically.

### Gateway disconnection (Sev 3, Sev 1 if control active)
- MINE OS keeps showing the last data with its age; it does not fabricate live values.
- Control commands fail closed (nothing is applied locally on failure).
- Restore gateway/network; verify fresh samples arrive; verify duplicates are counted (no double rows).
- Do not start manual retries of control commands until the gateway is healthy and feedback is verified.

### Sensor failure / stale data
- Identify via freshness indicators and device `lastSeenAt`.
- Do not mark the sensor "ok" to silence an alert; fix the source or acknowledge the incident with a reason.

### Network outage
- Local operation continues (no public-internet dependency at runtime).
- OIDC sign-in needs the IdP: use machine keys or an on-site IdP during an internet outage.
- After reconnection, verify that the gateway backlog is ingested once (duplicates counted).

### Disk exhaustion (Sev 2)
Symptoms (measured 2026-12-17): `/ready` returns `degraded` with `write:false` and a `writeError` such as `No space left on device`; authenticated **reads still work**; mutations and telemetry return `503 RATE_LIMIT_STORE_UNAVAILABLE` (fail-closed) or `500 INTERNAL_ERROR`; API logs carry the Postgres error per requestId.
- Find the consumer: `docker system df`, `df -h`, backups, container logs.
- **Free capacity externally** (extend the volume, delete old backups/logs). At 100% full you cannot free space through SQL: even `TRUNCATE` needs WAL space (proven in the drill).
- Do not delete the Postgres data volume. Do not raise limits to "make it work".
- After capacity is restored, verify: `/ready` shows `write:true`, a create succeeds, telemetry is accepted. Recovery is immediate (measured: ready + 201 right after the filler was removed).
- Then prune: run the retention job, rotate logs, verify the next backup.

### Backup failure (Sev 3)
- Check the backup log, disk space and DB reachability. Run `deploy/backup.sh` manually now. Never let the last good backup age past policy.

### Failed upgrade (Sev 2)
- `upgrade.sh` auto-rolls back when unhealthy; verify with `/ready`, then re-run `rollback.sh <stamp>` manually if needed.
- The database is forward-compatible (additive migrations); do not delete volumes.

### Server power loss (Sev 2)
- On restart, containers come back (`unless-stopped`); Postgres performs WAL recovery.
- Verify `/ready`, then data (list/read investigations, devices) and the outbox.
- Record recovery time (measured analogue: 18.1 s to ready after an abrupt kill).

### Suspected credential compromise (Sev 1)
- Revoke the credential: redeploy `MINEOS_API_KEYS_JSON` without it (or rotate OIDC client/users at the IdP).
- Inspect `audit_log` for the actor; export before pruning.
- Force re-login; review control intents in Governance.

## Evidence to preserve
API logs (requestId), `audit_log` export, `docker compose ps` and inspect output, the event timeline, screenshots. Never paste secrets or tokens into incident notes.

## Post-incident
Within one week: timeline, root cause, what worked/didn't, corrective actions with owners. Update this document and the runbook with anything learned.
