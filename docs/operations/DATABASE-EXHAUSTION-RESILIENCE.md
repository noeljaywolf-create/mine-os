# Database Exhaustion Resilience

_Status: implemented and verified by an executed drill (2026-12-17) on an
isolated 128 MB tmpfs PostgreSQL 16 with the real Postgres rate limiter._

## 1. Problem (measured, previous drill)

At 100% database storage, the shared Postgres rate limiter performed a write
on **every** request (`rate_windows` upsert), so even authenticated read-only
endpoints returned 500, and `/ready` reported 200 because it only probed the
connection. Writes failed normally; telemetry was refused.

## 2. Rate-limiter architecture options

| Option | Failure behaviour | Consistency | Operational cost | Verdict |
|---|---|---|---|---|
| **In-memory only** | Never fails on DB outage; limits are per process and reset on restart | Weak (per instance) | None | Supported for single-instance sites (`RATE_LIMIT_STORE=memory`) |
| **Redis** | Independent of the DB; needs its own HA/backup/auth | Strong shared | New service to run, secure and monitor | Not introduced: no multi-instance load evidence justifies it; the `RateLimiter` seam allows adding it later |
| **Postgres-backed** | Coupled to DB availability | Strong shared | Already required infrastructure | Kept as the primary store, now wrapped in a resilient layer |

**Implemented:** `ResilientRateLimiter(PostgresRateLimiter)`.
When the shared store fails, it falls back to a bounded per-instance
in-memory limiter, marks the result `degraded`, logs at most once per
minute, exposes health, and returns to distributed limiting automatically
on the next successful consume. Limits stay enforced locally during
degradation; nothing fails open silently.

## 3. Endpoint-sensitivity policy (implemented in `requireAuth`)

| Request class | Limiter store degraded | Rationale |
|---|---|---|
| `GET`/`HEAD` reads (investigations, sites, devices, telemetry reads, admin audit log) | **Allowed** under the per-instance fallback | Non-destructive; still limited locally; audited |
| `POST`/`PATCH`/`DELETE` (creates, transitions, approvals, device registration, telemetry ingest) | **Refused** with `503 RATE_LIMIT_STORE_UNAVAILABLE` + `Retry-After` | Mutations must not proceed while shared limits cannot be verified |
| Authentication | Always evaluated **before** the limiter; never skipped | Auth is never failed open |
| Equipment control | Not part of this API (SPA gateway gate, unchanged, fail-closed) | Never bypassed by limiter policy |

## 4. Readiness model (implemented)

`GET /ready` now reports capabilities separately (`RepositoryHealthProbe`):

| Field | Meaning | HTTP effect |
|---|---|---|
| `checks.connectivity` | `SELECT 1` works | false → 503 `not_ready` |
| `checks.read` | real table read works | false → 503 `not_ready` |
| `checks.write` | TEMP-table round-trip in the data filesystem works | false → 200 `degraded` (reads remain valuable; alerts cover writes) |
| `checks.writeError` | sanitised error (e.g. `No space left on device`) | diagnostic |
| `checks.storage.databaseSizeBytes` | database size (host disk is alerted via node_exporter) | informational |
| `checks.rateLimiter.degraded` | last consume hit the fallback | diagnostic |
| `checks.temporal.configured` | workflow client configured | diagnostic |

`GET /health` remains independent of the database (liveness).
Gauges exported on `/metrics`: `mineos_dependency_up{component="database"|"database_write"|"rate_limiter_store"}`,
`mineos_ready_status{status}`.

## 5. Drill evidence (executed)

Environment: `postgres:16-alpine`, data dir on a 128 MB tmpfs, published port;
API built from this commit with `ResilientRateLimiter`; disk filled externally
with `dd` (a filler file inside PGDATA, simulating the volume filling up).

```
before fill: status=ready write=True limiter=resilient(postgres)
tmpfs 128.0M 128.0M 0 100% /var/lib/postgresql/data
while full: status=degraded http=200 conn=True read=True write=False limiterDegraded=False sizeMB=8
READ while full: 200 total=0           <-- previously 500
WRITE while full: 503 {"error":{"code":"RATE_LIMIT_STORE_UNAVAILABLE",...}}
TELEMETRY while full: 503 (refused)
--- external capacity restored (filler.bin removed) ---
after restore: status=ready write=True
WRITE after restore: 201
READ after restore: 200 total=1
```

Notes:
- `rateLimiter.degraded` reflects the **last consume attempt**; the readiness
  snapshot taken before the first failing request shows false.
- Recovery required deleting the filler externally: at 100% full, even
  `TRUNCATE` cannot be WAL-logged (proven in the earlier drill). In production
  restore capacity by extending the volume or freeing logs/backups.
- Unit tests cover the policy: reads allowed during degradation, mutations 503,
  fallback still enforces its limit, and automatic recovery resets health.

## 6. Operations

- Alert before 100%: `node_filesystem_avail_bytes` < 15% warning, < 5% critical.
- During exhaustion: expect `degraded` readiness, 503 on mutations, 429/503 on
  telemetry, Postgres errors in API logs with requestIds. Reads keep working.
- `RATE_LIMIT_STORE=memory` is acceptable only for single-instance sites; it
  removes the DB coupling entirely at the cost of per-process limits.
