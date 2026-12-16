# MINE OS — SPA ↔ Backend API Integration Report

_Date: 2026-12-16. Scope: connect the React SPA to the hardened Fastify/Postgres
backend (`apps/api`) so Investigations persist server-side, without touching
the simulation kernel, telemetry ingestion, or the read/read-control device
gate. Commits: `812281c` (API layer), `184085e` (Investigations UI), this
increment (E2E + docs)._

## 1. Integration assessment (before changing code)

**What already worked**
- Backend: complete contract already — hashed API keys + OIDC RS256 verification,
  site isolation, Zod validation, idempotency, optimistic-locking transitions,
  soft delete, admin audit log, Postgres repository, Temporal starter.
- Frontend: declarative React Router (`src/main.tsx`), module registry
  (`src/app/modules.ts`), design system, simulation kernel store, telemetry
  gateway poller, demo local sign-in (AppShell, 12h localStorage session).
  No environment configuration existed anywhere in the SPA.

**What needed integration**
- A typed API client layer (none existed; the only fetch calls were ad-hoc
  gateway polls inside the store).
- An Investigations surface backed by the API — the existing "Incidents"
  module is a local simulation workflow, not persistence.
- Browser OIDC login (the API verified tokens; the SPA had no way to get one).

**What had to be preserved**
- Simulation kernel + Incidents/Scenarios/Alert workflows (local, deterministic).
- Read-only telemetry ingestion and pilot replay.
- `controlDevice` read/read-control gate (dispatch-first, fail-closed) —
  untouched; no control path was rerouted through this API.
- §6 backend guarantees already implemented (idempotency, versioning).

**Architectural weaknesses found**
- No `import.meta.env` typing (`src/vite-env.d.ts` added).
- Demo sign-in is local-only and must never be confused with backend auth —
  the new module keeps them visually and mechanically separate.
- The API has no `/sites` discovery endpoint; the module therefore takes an
  explicit Site ID (persisted in sessionStorage) and lets the backend deny.

**Potential breaking changes**
- Module registry widened with `investigations` (additive).
- New `src/api/` layer; no existing module modified except routing/registry.

## 2. Architecture delivered

```
src/api/
  config.ts          env → ApiConfig (baseUrl, timeout, OIDC client|null)
  errors.ts          ApiError {status, code, requestId, details, retryable}
  client.ts          ApiClient: timeout+caller-signal composition,
                     Authorization/X-Site-Id/Idempotency-Key centrally,
                     envelope→ApiError, 401 hook, safe logging
  tokenStore.ts      sessionStorage-only tokens; JWT exp decoding (UX only)
  oidc.ts            Authorization Code + PKCE (S256, state check, refresh)
  investigations.ts  typed service + zod runtime validation of responses
  index.ts           environment singleton wiring (tests inject their own)
src/modules/Investigations.tsx   backend-backed UI (list/detail/create/
                     transitions/approval/delete/audit; loading, empty,
                     error+retry, auth-expired, conflict, uncertain-create states)
```

Endpoints integrated: `GET /ready`, `GET /investigations` (status filter +
limit/offset), `GET /investigations/:id`, `POST /investigations`
(Idempotency-Key), `PATCH /investigations/:id/status` (expectedVersion),
`POST /investigations/:id/approval`, `DELETE /investigations/:id` (soft),
`GET /audit-log`.

**Data integrity in the client**
- Create idempotency key is generated once per logical create and retained
  across retries; TIMEOUT/NETWORK_ERROR surfaces an "uncertain outcome"
  retry state that replays safely instead of duplicating.
- Transitions always send the displayed record's `version`; 409
  `VERSION_CONFLICT` renders a refresh-before-retry workflow — the UI never
  overwrites a newer server version.
- 401 clears the stored credential and shows a re-login state; 403s render
  as explicit permission failures. Authorization is enforced server-side;
  the client only tracks expiry for UX.

## 3. Tests executed (actual results)

| Suite | Result |
|---|---|
| `src/tests/apiLayer.test.ts` (new) | **12/12** — headers, envelope errors, 401 hook, timeout/abort/network classification, service validation (`INVALID_RESPONSE`), conflict propagation, token store, PKCE challenge/redirect/callback/state-mismatch |
| `src/tests/investigationsUi.test.tsx` (new) | **2/2** — site-scoped list, idempotent create, conflict-then-refresh workflow, explicit not-configured state with zero fetch calls |
| Frontend full Vitest | **146/146 (9 files)**; production build passes; root + API + core-runtime typechecks clean |
| API (`apps/api`) | 19/19 + Postgres integration (skipped without `MINEOS_TEST_DATABASE_URL`) |
| **E2E vs real Postgres 16 + built API (production mode)** | **11/11 PASS** (`scripts/e2e-api-integration.mjs`): ready, idempotent create + byte-identical replay, list, transition, stale-version 409, viewer 403, cross-site 403, admin audit contains create, unauthenticated 401 — **then API restarted and the record re-read (`planning`, version 2), proving persistence across restarts** |

## 4. Environment / database changes required

- SPA build: `VITE_MINEOS_API_URL` (required for the module to be active),
  optional `VITE_MINEOS_API_TIMEOUT_MS`, `VITE_OIDC_ISSUER`,
  `VITE_OIDC_CLIENT_ID`, `VITE_OIDC_REDIRECT_URI` — see root `.env.example`.
  The IdP must register the SPA as a **public PKCE client** (no secret).
- API/CORS: the API origin must be in `CORS_ORIGINS` on the server (already
  supported) when the SPA is served from another origin.
- Database: **no changes** — integration uses the existing schema/endpoints.

## 5. Known limitations & outstanding production risks

- Manual credential entry exists for API-key deployments; tokens live in
  sessionStorage (tab-scoped). Refresh-token silent renewal is implemented
  (`refreshOidcTokens`) but automatic refresh-on-expiry scheduling in the UI
  is not yet wired — tokens expire visibly and prompt re-login.
- No `/sites` discovery endpoint: operators type the Site ID (server still
  enforces access). A sites endpoint scoped to the actor is a clean follow-up.
- The audit viewer is admin-only server-side; non-admins see an explicit
  forbidden state (by design).
- Temporal approval signalling remains best-effort server-side; a 409
  TEMPORAL_NOT_CONFIGURED is surfaced by the UI.
- Browser E2E (real IdP redirect round-trip) requires a deployed IdP +
  registered client; the PKCE unit tests + API E2E cover the mechanics.
- Pre-existing, unchanged: dependency majors (zod v4 / react-router v7),
  TLS/secrets/backup/observability/pen-test operations items, commissioned
  gateway proving for real device control.

## 6. Regression statement

Simulation kernel, Incidents/Scenarios, telemetry ingestion, gateway
read-only polling and the read/read-control `controlDevice` gate were not
modified. Full verification for this increment: frontend Vitest **146/146**,
production build passes, API suite 19/19 (+1 Postgres-gated skip),
core-runtime typecheck exit 0, and the §3 E2E run against real
PostgreSQL with an API restart persistence check.
