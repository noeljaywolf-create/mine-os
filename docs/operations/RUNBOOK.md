# MINE OS — Operations Runbook (Monitoring, Alerting, Incident Response)

_Everything here maps to mechanisms that exist in the code. Thresholds are
starting points to tune per site._

## 1. Signals available today

| Signal | Where | Use |
|---|---|---|
| Liveness | `GET /health` | Process restart probes. |
| Readiness | `GET /ready` (503 when DB unreachable) | LB membership, paging. Includes store kind, limiter kind, auth methods, Temporal config. |
| Metrics | `GET /metrics` (admin bearer, Prometheus text) | `mineos_http_requests_total{method,route,status}`, `mineos_http_request_duration_seconds_{sum,count,max}{route}`, `mineos_uptime_seconds`. |
| Structured logs | API stdout (Fastify JSON) | `reqId` correlation, status, response time. Never tokens/secrets. |
| Audit trail | `audit_log` table / admin API | Auth denials, rate limits, creates, transitions, deletes, workflow outcomes. |
| Workflow outbox | `workflow_outbox` table | `pending` backlog, `dead` rows. |
| Control intents | Governance UI / control audit | dispatched / blocked / failed device commands with commandId. |

Prometheus scrape config:

```yaml
scrape_configs:
  - job_name: mineos-api
    scheme: https
    authorization:
      credentials_file: /etc/prometheus/mineos-scrape-key
    static_configs:
      - targets: ['mineos-api.internal:8787']
```

## 2. Alert definitions (Prometheus rules)

```yaml
groups:
  - name: mineos
    rules:
      - alert: MineosApiDown
        expr: up{job="mineos-api"} == 0
        for: 2m
      - alert: MineosNotReady
        # /ready failing usually means PostgreSQL is unreachable
        expr: probe_success{job="mineos-ready"} == 0
        for: 3m
      - alert: Mineos5xxRate
        expr: sum(rate(mineos_http_requests_total{status=~"5.."}[5m])) / clamp_min(sum(rate(mineos_http_requests_total[5m])), 0.001) > 0.05
        for: 5m
      - alert: MineosAuthFailureSpike
        expr: sum(rate(mineos_http_requests_total{status="401"}[5m])) > 1
        for: 10m
      - alert: MineosRateLimited
        expr: sum(rate(mineos_http_requests_total{status="429"}[5m])) > 5
        for: 10m
      - alert: MineosLatencyHigh
        expr: |
          sum(rate(mineos_http_request_duration_seconds_sum[5m]))
          / clamp_min(sum(rate(mineos_http_request_duration_seconds_count[5m])), 0.001) > 1
        for: 10m
```

Database-side (scrape `postgres_exporter` or use the managed metrics):
connection count vs `PG_POOL_MAX × instances` + superuser reserve,
`pg_stat_activity` long-running transactions (> 30 s), replication lag,
disk space, backup age.

## 3. Dashboard layout (diagnose, don't decorate)

Row 1 – golden signals: request rate, error rate by status, p50/p95/p99 per
route, saturation (DB connections, pool waits, event-loop lag).
Row 2 – identity: 401/403 by route, OIDC/JWKS fetch failures (API logs),
token refresh failures (SPA telemetry/logs).
Row 3 – async: outbox pending/dead counts, relay failures from audit
(`workflow.start` outcomes).
Row 4 – dependencies: Postgres latency, rate-limiter contention (see §6),
gateway availability per site, control command acknowledgements.

## 4. Incident response

**Severity guide.** SEV1: data loss/corruption, cross-site access, control
command misfire. SEV2: API unavailable or not ready. SEV3: degraded latency,
single integration down.

1. **Detect** (alert) → 2. **Triage**: is it API, DB, IdP, gateway, or network?
(3. **Mitigate** with the table below) → 4. **Record** in the audit trail and
an incident note → 5. **Post-incident review**: timeline from logs/audit,
root cause, follow-ups.

| Symptom | Likely cause | First response |
|---|---|---|
| `/ready` 503, `connectivity:false` | Postgres down or unreachable | Check DB service/disk; restore service; verify data integrity, then restart API if needed. |
| `/ready` 200 `degraded`, `write:false` | Storage exhausted / DB read-only | Free capacity externally (see INCIDENT-RESPONSE disk playbook); reads remain available meanwhile. |
| All requests 401 | IdP outage or key rotation | Check JWKS fetch errors in logs; verify `OIDC_ISSUER`; API keys still work as fallback if configured. |
| Sudden 429 wave | Abuse, runaway client, or shared limiter contention | Inspect actor pattern; raise `RATE_LIMIT_PER_MIN` only with justification; block abusive keys. |
| 5xx spike | Code bug, DB timeouts, pool exhaustion | Check API logs by `reqId`; DB timeouts (`PG_*_TIMEOUT_MS`) indicate slow queries/locks. |
| Outbox `dead` rows | Temporal down/unreachable for > max attempts | Fix Temporal, then requeue manually: `UPDATE workflow_outbox SET status='pending', attempts=0, next_attempt_at=now() WHERE status='dead';` |
| Suspicious admin activity | Credential leak | Revoke the key (deploy without it), inspect `audit_log`, rotate IdP client secret (none in SPA), force re-login. |
| Control commands failing | Gateway down / interlocks | Do **not** bypass; device state remains unchanged (fail-closed). Restore gateway, verify feedback before retrying. |
| Backup alert (no fresh dump) | Cron/storage failure | Fix job; take an immediate manual backup; run a restore drill before trusting the next backup. |

## 5. Log correlation

Every response carries `x-request-id` (also in error envelopes as
`requestId`) and every log line includes `reqId`; audit rows carry
`request_id`. To investigate: grab the requestId from the user's error,
then search API logs and `SELECT * FROM audit_log WHERE request_id = '...'`.

Sensitive data policy: tokens, API keys, passwords and authorization
headers are never logged (verified in code review). If you add logging,
keep that rule.

## 6. Known performance characteristics (measured 2026-12-16)

On this workstation against Postgres 16 in Docker:

| Workload | Throughput | p50 / p95 / p99 |
|---|---|---|
| Mixed reads/writes, 5 concurrent, Postgres limiter | ~38 req/s | 96 / 324 / 665 ms |
| Mixed reads/writes, 20 concurrent, Postgres limiter | ~41 req/s | 399 / 1058 / 1377 ms |
| Mixed reads/writes, 50 concurrent, Postgres limiter | ~44 req/s | 1064 / 1719 / 2174 ms |
| Mixed reads/writes, 20 concurrent, in-memory limiter | ~155 req/s | 102 / 295 / 411 ms |
| Mixed reads/writes, 50 concurrent, in-memory limiter | ~173 req/s | 268 / 448 / 610 ms |

**Diagnosed bottleneck:** the Postgres rate limiter serialises on the actor's
counter row (one row per actor, updated by every request). Multi-actor
traffic is unaffected proportionally (contention is per actor), but a single
hot credential caps at ~40 req/s with this limiter. Mitigations in order of
preference: many actors with distinct keys; `RATE_LIMIT_STORE=memory` on
single-instance deployments; if a single actor must exceed this, shard the
counter row or move rate limiting to Redis (not implemented). These numbers
are a baseline on one machine, not a capacity claim.

## 7. Useful maintenance SQL

```sql
-- Cleanup (schedule daily): expired idempotency keys, stale rate windows
DELETE FROM idempotency_keys WHERE expires_at < now();
DELETE FROM rate_windows WHERE window_start < now() - interval '1 day';
-- Outbox health
SELECT status, count(*) FROM workflow_outbox GROUP BY status;
-- Recent audit
SELECT at, actor_id, action, outcome FROM audit_log ORDER BY seq DESC LIMIT 20;
```
