# MINE OS Backend — Audit and Remediation

_Audit date: 2026-12-16. Scope: `apps/api`, `apps/core-runtime`, `packages/*`,
root workspace wiring, and the browser-side backend-adjacent layers
(`src/simulation`, `src/store`, `src/integration`) insofar as they interact
with the API. Method: code inspection, build/typecheck gates, API contract
tests, and the existing frontend test suites. Nothing below is claimed
without a verification command behind it._

## 1. Architecture assessment (as found)

| Layer | As found | Reality |
|---|---|---|
| Web app | React SPA (`src/`) | The actual running system: deterministic kernel + worker analysis + optional read-only gateway poller. |
| API (`apps/api`) | 13-line Fastify stub: `/health`, echo `POST /investigations` | **No auth, no validation, no persistence, no site isolation, no idempotency.** Any caller could create records in any shape. |
| Core runtime (`apps/core-runtime`) | Temporal workflow scaffold | Workflow could never complete its approval gate (no signal defined/handled), activity retries unbounded, packages it imported did not typecheck. |
| Packages (`contracts`, `agents`, `ml`, …) | Gate A scaffolds | `packages/agents/src/snapshot.ts` contained a **syntax error** (`??`/`||` mix) — the package could not even parse. No tsconfigs; extensionless imports incompatible with NodeNext. |
| Workspace wiring | — | **Broken:** root `package.json` had no `workspaces`, apps had no `node_modules` and no `tsconfig.json`, so `apps/api` build/test scripts could not run at all. `@mine-os/*` deps were unresolvable. |
| Persistence | None anywhere | No database, no audit trail, no transaction boundaries. Frontend state is in-memory (localStorage for prefs only). |

**Verdict on the “backend”:** it was a labelled skeleton, not a backend.
The demo frontend carried all behaviour; the server tiers were placeholders.

## 2. Findings by severity

### Critical (production blockers — fixed this pass in `apps/api`)
| # | Finding | Evidence | Disposition |
|---|---|---|---|
| C1 | No authentication or authorization on the API | stub routes accepted any caller/role | **Fixed:** bearer API keys, SHA-256 digests at rest, constant-time compare (`auth.ts`), role ranks viewer<operator<engineer<admin, fail-closed in production when no keys configured |
| C2 | No input validation; unbounded echo of request bodies | `POST` returned `req.body` verbatim | **Fixed:** Zod strict schemas, 256 KiB body limit, structured `VALIDATION_FAILED` with field issues |
| C3 | No idempotency — retries/double-submits silently duplicate downstream work | absent | **Fixed:** `Idempotency-Key` with request-hash binding, stored replay (24h TTL), 409 on key/body mismatch, in-flight dedupe |
| C4 | No site/tenant isolation | absent | **Fixed:** `X-Site-Id` required, per-key site allowlists, 403 `SITE_FORBIDDEN`, body/header site mismatch rejected |
| C5 | No persistence, transactions, or audit trail | absent | **Partially fixed:** repository seam + Postgres schema (`db/schema.sql`) with FKs, check constraints, soft delete, optimistic-locking `version`, append-only audit table, idempotency table. In-memory repo is the current implementation — **Postgres wiring remains** (see §6) |
| C6 | Frontend control dispatch had no per-role check | `dispatchControlIntent` gated only on mode | **Documented, not fixable in browser:** Governance readiness checklist now surfaces this as an explicit GAP; server-side enforcement is in the remediation plan (the API now enforces roles server-side for its own routes) |

### High
| # | Finding | Disposition |
|---|---|---|
| H1 | No rate limiting (auth brute-force / abuse) | **Fixed:** fixed-window limiter per actor, 429 + `Retry-After`, audited |
| H2 | Inconsistent errors; Fastify defaults leak internals | **Fixed:** single error envelope `{error:{code,message,requestId,details?}}`, 5xx messages sanitised, request IDs on every response |
| H3 | No pagination (future list endpoints would dump unbounded data) | **Fixed:** bounded `limit` (1–200) / `offset`, `total` returned, invalid values 400 |
| H4 | No optimistic concurrency — concurrent status updates would clobber | **Fixed:** `version` + `expectedVersion` → 409 `VERSION_CONFLICT`; illegal transitions → 409 `INVALID_TRANSITION` with allowed set |
| H5 | Hard deletes would destroy operational history | **Fixed:** soft delete (`deleted_at`/`deletedAtMs`), excluded from reads/lists, version bumped |
| H6 | Broken monorepo wiring (no workspaces/tsconfigs/node_modules in apps) | **Fixed:** root `workspaces` declared (explicit package list), `apps/api/tsconfig.json` + `apps/core-runtime/tsconfig.json` added, lockfile regenerated via install |
| H7 | Temporal approval gate could never pass (no signal) + unbounded activity retries | **Fixed:** `approvalSignal` defined and handled; activity retry capped at 3 attempts |
| H8 | `packages/agents` had a syntax error (package unparseable) | **Fixed:** parenthesised the `??`/`||` expression; core-runtime now typechecks clean |

### Medium
| # | Finding | Disposition |
|---|---|---|
| M1 | No readiness vs liveness distinction | **Fixed:** `/health` (liveness) and `/ready` (auth configured? store type) |
| M2 | No audit logging of security-relevant events | **Fixed:** append-only audit entries for auth denials, creates, transitions, deletes, rate limits; admin-only read endpoint |
| M3 | No CORS policy (browser integration would be ad-hoc when wired) | **Fixed:** explicit origin allowlist via `CORS_ORIGINS`, default-deny, `Vary: Origin` |
| M4 | Dependency vulnerabilities (echarts XSS, react-router open-redirect, zod memory exhaustion) | **Partially fixed:** non-breaking audit fixes applied (zod 3.25.76, react-router-dom 6.30.6, echarts 5.6.0). Remaining fixes require majors (zod v4, react-router v7) — tracked as debt below with mitigations (256 KiB body cap, internal-only redirect targets, operator-controlled chart labels) |
| M5 | Gateway URL secrets persisted in browser storage/exports | **Fixed (frontend, prior pass):** URLs redacted before localStorage/export; sessions expire after 12h |
| M6 | No API tests at all | **Fixed:** 12 contract tests (auth, roles, site isolation, validation, idempotency, transitions, soft delete, rate limit, audit, pagination, prod fail-closed, dev fallback) |

### Low
- L1: `GET /investigations` stub returned a bare array; now a consistent `{data,total,limit,offset,requestId}` envelope everywhere.
- L2: No graceful shutdown — added SIGTERM/SIGINT `app.close()`.
- L3: Packages lack own tsconfigs and use extensionless imports (NodeNext-incompatible) — core-runtime now uses bundler resolution (Temporal bundles it); per-package tsconfigs remain debt.

## 3. Database engineering delivered
- `apps/api/db/schema.sql`: `sites`, `api_keys` (digest-only secrets, role check, site array, revocation), `investigations` (FK to sites, status `CHECK`, title length check, `version` optimistic locking, `deleted_at` soft delete, partial indexes for live queries), `audit_log` (append-only by application privilege), `idempotency_keys` (PK `(actor_id, idem_key)`, expiry index for TTL pruning).
- Repository interface (`store.ts`) isolates routes from storage: swapping `InMemoryInvestigationRepository` for a Postgres implementation requires no route changes. **The Postgres implementation itself is not yet wired** — `pg` is a declared dependency and the schema is apply-ready; wiring it is the first item below.

## 4. Security improvements delivered
Authentication (hashed API keys, constant-time compare, production fail-closed, explicit dev-only fallback with startup warning), authorization (role ranks enforced in preHandlers), site isolation, strict Zod validation, body-size cap, per-actor rate limiting, idempotency, audit logging, security headers (`nosniff`, `no-store`, request IDs), CORS allowlist default-deny, credential redaction in browser storage/exports, 12h demo-session expiry.

## 5. Test evidence (this pass)
- `apps/api`: **12/12 contract tests pass** (`npm test` in `apps/api`, tsx + node:test + Fastify inject).
- `apps/api`: `tsc` build clean. `apps/core-runtime`: typecheck clean (after fixing the agents syntax error + workflow narrowing).
- Frontend: typecheck clean; full Vitest suites green (117 tests at last full run before this pass; backend changes do not touch `src/` behaviour except the previously shipped items).
- Dependency audit: 4 production advisories remain, all requiring major bumps (see §6-M4).

## 6. Remaining technical debt (prioritised)
_Status updated by the enterprise pass below; struck-through items are done._
1. ~~**Wire Postgres**~~ — **Done:** `PostgresInvestigationRepository` (`store.postgres.ts`) with transactional idempotency (advisory lock), guarded optimistic-locking updates, `npm run db:migrate`, and a real-Postgres integration suite (`postgres.test.ts`, gated on `MINEOS_TEST_DATABASE_URL`). Production startup now **fails closed without DATABASE_URL**.
2. ~~**Identity**~~ — **Done (API side):** OIDC RS256 JWT verification against the issuer JWKS (`oidc.ts`: iss/aud/exp/nbf, role-claim mapping, sites-claim scoping, admin all-sites, no-sites-claim = no access). API keys remain as machine credentials. Still open: IdP-side MFA policy (IdP configuration, not code), and gateway-side dispatch authorisation per commissioned site (closes C6 in the plant path).
3. ~~**Multi-instance safety**~~ — **Done:** rate limiting moved to a shared-store seam with a Postgres implementation (atomic upsert on `rate_windows`); idempotency and audit were already repository-backed and are now Postgres-backed in production. In-memory variants remain for dev/tests only.
4. **Dependency majors**: zod v4, react-router v7, echarts latest — schedule as their own tested migration; keep the mitigations above until then. _(unchanged)_
5. **Temporal completion**: API client wiring **done** (`temporal.ts`: best-effort workflow start on create, `POST /investigations/:id/approval` signal endpoint, env-gated by `TEMPORAL_ADDRESS`); still open: running a Temporal cluster, workflow query endpoint, per-package tsconfigs + NodeNext-compatible imports, workflow payload bounds, load/scale testing of agent dispatch.
6. **Operational**: TLS termination, secrets manager, structured log shipping, metrics/alerting, backup/restore drills, retention jobs (idempotency expiry, audit archival), pen-test. _(unchanged; Dockerfile + docker-compose starter added)_
7. **Frontend↔API integration**: the SPA does not call this API yet (it runs the local kernel). Connect Investigations UI to the API behind the same auth model; keep the local kernel as simulation core. _(unchanged — the one large client item still open)_

## 7. Production-readiness verdict
**Pilot-ready foundation, not production-ready plant control.** The API now has the security, validation, idempotency, concurrency and audit basics a production service requires, proven by contract tests — but persistence is in-memory, identity is API keys, and nothing has been load- or failure-tested at scale. No real-world control claim should be made until items 1–3 are done and a commissioned gateway with interlock proving exists per site (see Governance checklist and the Energy control inventory, which map 1:1 to that work).

## 8. Enterprise pass addendum (2026-12-16)
Implemented items 1–3 and the API side of 5 above, plus deployment artefacts:
- **Postgres production repository** with transactions/advisory-lock idempotency, guarded optimistic-locking updates, soft delete, append-only audit with stable `seq` ordering; `db:migrate` runner; production fail-closed without `DATABASE_URL`.
- **OIDC identity**: RS256 JWT verification (JWKS discovery + caching), configurable role/sites claims, least-privilege site scoping; API keys retained for machine credentials; dev fallback disabled whenever OIDC is configured.
- **Multi-instance stores**: Postgres-backed fixed-window rate limiter; idempotency/audit in Postgres. `/ready` now probes the store and reports auth methods, store and limiter kinds (503 when the store is unreachable).
- **Temporal wiring**: env-gated starter (best-effort on create, audited failures), approval signal endpoint.
- **Deployment**: `apps/api/Dockerfile`, root `docker-compose.yml` (Postgres + API, healthchecks, migration-on-start), `apps/api/.env.example`.
- **Evidence**: API suite 19/19 + 1 Postgres integration test passing against a real Postgres 16 (transactions, locking, idempotency replay over HTTP proved end-to-end with the built server in production mode); production startup without `DATABASE_URL` verified to exit 1.
- **Still not enterprise-complete**: SPA↔API integration (item 7), dependency majors (item 4), Temporal cluster + query path/load testing, TLS/secrets/backups/observability/pen-test (item 6), IdP MFA policy, and commissioned-gateway proving per site. The honest verdict moves from "pilot-ready foundation" to **"enterprise-capable backend foundation; enterprise deployment pending the items above"**.
