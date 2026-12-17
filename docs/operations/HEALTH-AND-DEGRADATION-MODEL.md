# Health and Degradation Model

_How MINE OS distinguishes "the app is down" from "the database, a worker, the
gateway or the telemetry is unhealthy", and what an operator should do._

## 1. Signal map

| State | Detected by | Operator sees | Alert (RUNBOOK) |
|---|---|---|---|
| Application running | `GET /health` 200 (DB-independent) | Process up | `MineosApiDown` (scrape `up==0`) |
| Database unavailable | `/ready` 503 `not_ready`, `connectivity:false` | Readiness red; writes and reads error with structured 500 | `MineosNotReady` |
| Database degraded (writes fail, e.g. storage full) | `/ready` 200 `degraded`, `write:false`, `writeError` | Reads work; mutations 503 `RATE_LIMIT_STORE_UNAVAILABLE`; telemetry refused | disk-space alerts + `MineosDependencyDown{component="database_write"}` |
| Storage capacity critical | host `node_exporter` filesystem metrics (DB container cannot see the host disk) | Disk alerts; eventual degraded state | `NodeFilesystemLow` (<15% warn, <5% crit) |
| Rate-limiter store degraded | `/ready` `rateLimiter.degraded`; gauge `rate_limiter_store`; throttled warning logs | Reads continue; mutations refused | `MineosDependencyDown{component="rate_limiter_store"}` |
| Background workers unavailable | Outbox backlog (`workflow_outbox` pending/dead), relay audit outcomes | Workflow starts delayed; dead rows need requeue | `MineosOutboxBacklog` / `MineosOutboxDead` |
| Temporal unavailable | Outbox rows stay pending with attempts growing; audit `retry-in-...` | Investigations stay `created` until Temporal returns | `MineosOutboxBacklog` |
| Industrial gateway disconnected | SPA gateway poller `lastError`/failure count (exponential backoff 5s→60s); device `lastSeenAt` ages | Stale data visibly aged, never shown as live; control commands fail closed | `MineosGatewayDisconnected` (SPA-side) |
| Telemetry stale / missing | `devices.lastSeenAt` vs now; samples keep `observedAt` | Operators see freshness; no fabricated values | `MineosTelemetryStale` |
| Auth anomaly | `audit_log` (401/403 bursts), `MineosAuthFailureSpike` metric rule | Repeated denials | `MineosAuthFailureSpike` |
| Certificate expiry | proxy/gateway cert checks (external) | TLS failures; OIDC denied (fail-closed) | `MineosCertificateExpiring` (external check) |
| Backup failing | backup job exit status / log | No fresh dump | `MineosBackupMissing` (external check) |

## 2. Severity ladder for operators

1. **Not ready (503)** → all users affected → SEV2: DB/network/service.
2. **Degraded (200, write:false)** → reads only → SEV2 if prolonged: storage or limiter store; free space / check `/ready.writeError`.
3. **Gateway/telemetry unhealthy** → data stale → SEV3 (SEV1 if control was active: commands fail closed).
4. **Workers/Temporal** → investigations stuck in `created` → SEV3; requeue dead outbox rows after Temporal recovers.

## 3. What is never done

- Liveness is never tied to the database (`/health` stays 200 during DB outages).
- Stale telemetry is never relabelled as current (observedAt is preserved).
- A failed gateway command is never shown as applied (fail-closed, audited).
- A limiter outage never fails open silently (fallback limits + explicit policy).

## 4. Recovery guidance

See `RUNBOOK.md` §4 and `INCIDENT-RESPONSE.md` playbooks. Recovery times measured in drills: database restart → ready in ~3 s; abrupt power-loss analogue → 18.1 s; disk restoration → ready immediately after capacity was freed.
