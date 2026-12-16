# MINE OS — Enterprise Production Readiness Report

_Date: 2026-12-16. Scope: repository-wide audit after the backend, auth and
SPA-integration passes. Method: code inspection, executed test suites,
real-PostgreSQL drills, load measurements. Every claim below is tagged with
its evidence status. No certification is claimed._

## 1. Initial readiness assessment

Baseline verified in code before this pass: Postgres repository + transactional
idempotency + advisory locks + optimistic locking + append-only audit +
migration runner + shared rate limiter + readiness probe; OIDC verification,
JWKS caching, role/site authorization, API keys, silent refresh, rotation,
revocation, PKCE+nonce, site discovery; SPA connected for Investigations;
simulation kernel, telemetry and the read/read-control device gate intact.

Gaps found in this audit (severity):

| # | Severity | Finding | Evidence | Disposition |
|---|---|---|---|---|
| F1 | High | Workflow start was best-effort inline; a Temporal outage stranded investigations with only an audit note | `app.ts maybeStartWorkflow` (pre-change) | **Fixed**: durable outbox + lease-claimed relay, exponential backoff, dead-letter |
| F2 | High | Postgres pool had no connection/query/statement timeouts → a stalled DB could hang request workers | `index.ts` Pool options | **Fixed**: 5s connect / 10s query+statement (env-tunable) |
| F3 | Medium | JWKS cached 10 min with no reload on unknown `kid` → IdP key rotation denied valid users | `oidc.ts loadJwks` | **Fixed**: one forced reload on unknown kid |
| F4 | Medium | OIDC discovery/JWKS fetch had no timeout | `oidc.ts` | **Fixed**: 5s AbortSignal |
| F5 | Medium | No metrics endpoint; `/ready` didn't report DB latency | — | **Fixed**: admin `/metrics` (Prometheus text), `storeLatencyMs` |
| F6 | Medium | Minimal security headers (only nosniff/no-store) | `app.ts onRequest` | **Fixed**: CSP, frame-deny, referrer, permissions, HSTS |
| F7 | Medium | No request/connection timeouts at the HTTP layer | Fastify options | **Fixed**: 30s request / 10s connection |
| F8 | Medium | No CI pipeline | `.github/` absent | **Fixed**: `ci.yml` (workflow untested until pushed to GitHub) |
| F9 | Medium | No backup tooling/runbook/DR evidence | docs absent | **Fixed**: `db-backup.mjs`, `BACKUP-DR.md`, executed restore drill |
| F10 | Low | No load baseline nor known bottleneck documented | — | **Fixed**: `load-test.mjs`, measured numbers in `RUNBOOK.md` §6 |
| F11 | Low | Four production dependency advisories (echarts, react-router, zod) need majors | `npm audit` | **Deferred (documented)**: blind major upgrades rejected; mitigations recorded |

No confirmed SQL injection, auth bypass or cross-site leak was found in this
pass (the earlier substring role-mapping escalation was already fixed in `40fb516`).

## 2. Changes implemented (this pass)

- `apps/api/src/metrics.ts` (new): dependency-free Prometheus registry.
- `apps/api/src/workflowRelay.ts` (new): durable outbox relay.
- `apps/api/src/store.ts`, `store.postgres.ts`: outbox contract (enqueue,
  lease claim with `FOR UPDATE SKIP LOCKED`, started/dead marks).
- `apps/api/db/schema.sql`: `workflow_outbox` (+ partial pending index).
- `apps/api/src/app.ts`: security headers, HTTP timeouts, `/metrics`,
  store latency in `/ready`, outbox-based enqueue (no inline starts).
- `apps/api/src/index.ts`: bounded pool timeouts, `RATE_LIMIT_STORE` switch
  (Postgres default; memory only for single-instance), relay lifecycle
  (start / stop on shutdown).
- `apps/api/src/oidc.ts`: bounded fetches, rotation reload.
- `apps/api/src/enterprise.test.ts`: header, metrics, rotation and outbox tests.
- `scripts/db-backup.mjs`, `scripts/load-test.mjs` (new).
- `docker-compose.yml`, `apps/api/Dockerfile` (previous pass, unchanged).
- Docs (new): `DEPLOYMENT.md`, `RUNBOOK.md`, `BACKUP-DR.md`,
  `KNOWN-LIMITATIONS.md`, this report.

## 3. Verification executed (actual results)

- **API suite**: 26/26 pass (+1 Postgres-gated skip when no test DB).
- **Postgres integration**: passing against real Postgres 16 (schema,
  transactions, locks, idempotency, shared rate limit).
- **E2E vs production-mode built API + Postgres**: 13/13 checks pass;
  record re-read after API restart (persistence across restarts proven).
- **Multi-instance**: two API processes on one database → identical record
  from an idempotent create on both; a rate limit exhausted on instance A
  returns 429 on instance B (shared authorization limit).
- **DR drill**: backup 1.0 s, restore 2.9 s, API verified with a write after
  restore, RTO ≈ 6 s, RPO 0 at the drill point (no WAL archiving).
- **Load**: mixed workload 5/20/50 concurrent; ~170 req/s, p95 ≈ 450 ms at
  50 concurrent with the limiter out of the path; diagnosed Postgres
  limiter contention at ~40 req/s single-actor (RUNBOOK §6).
- **Frontend**: 156/156 Vitest tests pass; production build passes.
- **Typechecks**: root, API, core-runtime all clean.

## 4. Deployment improvements

Dockerfile (non-root), Compose with healthchecks + migration-on-start,
env template, release/rollback procedure, reverse-proxy/TLS example,
migration sequencing policy, health/readiness semantics, container-security
recommendations (`DEPLOYMENT.md`). Kubernetes deliberately not introduced:
nothing in the architecture requires orchestration yet.

## 5. Status of every open item

**Implemented and verified:** security headers, HTTP + pool timeouts, JWKS
rotation reload, metrics endpoint, durable workflow outbox/relay, multi-instance
idempotency + rate limiting, persistence across restarts, backup script and
restore drill, multi-instance test, load baseline.

**Implemented but not fully verified:** CI workflow (runs only on GitHub),
container image (not built here), PITR restore procedure (not executed),
audit-log retention jobs (SQL provided, not scheduled), alert rules
(defined, not deployed on a Prometheus stack).

**Requires external infrastructure:** real IdP round-trip, TLS/WAF at the
edge, managed Postgres HA/PITR, Temporal cluster, Prometheus/Grafana
deployment, container/image scanning.

**Requires physical site commissioning:** device control through a
commissioned gateway with interlock and feedback proving (MINE OS today
mirrors state on gateway acknowledgement, not device feedback), field
calibration, safety case.

**Not implemented:** dependency majors, Redis rate limiting / sharded
counters, ML training artifacts, SPA token-refresh UI notification, site
CRUD API.

## 6. Updated production-readiness assessment

| Layer | Assessment |
|---|---|
| Backend API (app-level) | ~85%: durable, multi-instance safe, observable, recoverable; remaining items are external (IdP, TLS, HA cluster) |
| Data layer | ~75%: verified restore drill; PITR/HA depend on the managed service |
| Operations | ~45%: runbook/alert definitions/CI exist; nothing is deployed or paged in a real environment yet |
| Industrial control | Unchanged and honest: simulation + gated dispatch; physical readiness is per-site commissioning work |
| Frontend | Connected for Investigations; simulation remains local by design |

**Verdict: the application and data layers are production-capable for a
single-site pilot deployment today; enterprise production depends on the
external infrastructure items above plus site commissioning.** No percentage
here substitutes for a real deployment exercise on the customer's
infrastructure.
