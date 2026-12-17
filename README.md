# MINE OS

**Industrial operations intelligence for underground mining** — one operating
picture across water, power, production and risk, backed by a deterministic
coupled simulation and a persistent, auditable backend.

**Live demo:** https://noeljaywolf-create.github.io/mine-os/
**Guide:** [MINE-OS-USER-AND-ENGINEERING-GUIDE.md](./MINE-OS-USER-AND-ENGINEERING-GUIDE.md) · **Release status:** Enterprise Pilot v1.0.0-rc1 ([docs/releases](./docs/releases))

---

## What MINE OS does

MINE OS connects dewatering, power and production into one canonical state:

- **DeepWater Intelligence** — sump water balance, level forecasts, pumping capability and uncertainty.
- **Mine Impact Intelligence** — zone availability, deferred tonnes, energy cost and recovery exposure.
- **Engineering Lab** — hydraulic solving, joint-failure stress cases, recovery comparison, investment studies and graded engineering challenges.
- **Mission Control / Digital Twin / Energy / Production / Forecast / Analytics** — the shared operating picture, dependency graph and decision surfaces.

Every module reads the same state: trip a feeder in the Digital Twin and the
consequence appears in the sump forecast, the production table, the incident
record and the decision ledger.

## Platform capabilities

| Area | Capability |
|---|---|
| Simulation core | Deterministic coupled power → hydraulics → storage → production kernel; scenario branching, replay, exports (PDF/CSV/JSON) with provenance. |
| Backend API | Fastify 5 / Node 22 service (`apps/api`) with hashed API keys + OIDC RS256 identity, server-side role ranks, per-site isolation, Zod validation, idempotency, optimistic locking, soft delete and an append-only audit trail. |
| Persistence | PostgreSQL 16 repository with transactional idempotency and a migration runner; in-memory store only for development/tests. |
| Identity | OIDC Authorization Code + PKCE in the SPA (nonce/state bound), silent token refresh with rotation and revocation handling, or machine API keys. |
| Industrial data | Site-scoped device registry and telemetry ingestion (duplicate protection, future-timestamp rejection, last-seen freshness), retention job. |
| Device control | Read-only by default. Read & control mode dispatches to a commissioned gateway first and mirrors locally only on acknowledgement — fail-closed. |
| Resilience | Capability-based `/ready` (connectivity/read/write/storage), Prometheus `/metrics`, durable workflow-start outbox with retry/dead-letter, degraded rate limiting on shared-store failure. |
| Deployment | Production Compose package, installer lifecycle (`install/upgrade/rollback/backup/restore/uninstall`), SBOM and image scans. |

## Architecture

```
Browser (SPA: React + Vite) ── /api ──► API (Fastify, Node 22) ──► PostgreSQL 16
        │                                  │
        │                                  ├──► Temporal (optional: workflow starts via durable outbox)
        │                                  └──► OIDC provider (token verification)
        └──► Industrial gateway (read: /samples/latest · control: /control, gated)
```

Monorepo layout: the SPA lives at the repository root (`src/`), the API in
`apps/api`, Temporal workflows in `apps/core-runtime`, shared code in
`packages/*` (npm workspaces).

## Quick start (development)

```bash
npm install
npm run dev            # SPA at http://localhost:5173

# API (separate terminal; Postgres optional in dev)
npm run dev --workspace=@mine-os/api   # http://localhost:8787
```

Configuration: see [.env.example](./.env.example) (SPA) and
[apps/api/.env.example](./apps/api/.env.example) (API). The SPA shows an
explicit "not configured" state when `VITE_MINEOS_API_URL` is unset — it never
falls back to mock data silently.

## Deployment (on-premises mining site)

```bash
cp .env.production.example .env.production    # or let the installer generate secrets
deploy/install.sh                             # validates host, builds, migrates, starts
```

Then open `http://<server-ip>:8080/`. Day-2 operations:

```bash
deploy/upgrade.sh      # pre-upgrade backup, rollback tagging, health gate
deploy/rollback.sh     # restore the previous images
deploy/backup.sh       # compressed dump + SHA-256 checksum
deploy/restore.sh <dump> --yes
deploy/uninstall.sh    # keeps data unless --purge-data
```

Full guides: [docs/deployment](./docs/deployment) · [docs/operations](./docs/operations).

## Verification

```bash
npm run typecheck                              # strict TS (SPA, API, core-runtime)
npx vitest run                                 # frontend suite (156 tests)
npm test --workspace=@mine-os/api               # API contract suite (+ Postgres integration when MINEOS_TEST_DATABASE_URL is set)
npm run build                                  # production SPA build
node scripts/release-gate.mjs                   # full release gate (all of the above + compose config, script syntax, security ceilings, docs)
```

Executed drills and their evidence live in `docs/releases/` and
`docs/operations/` (backup/restore, power-loss recovery, gateway outage,
TLS certificate validation, disk exhaustion, telemetry resilience).
The browser E2E suite (`npm run test:e2e`) remains partially unstable under
sustained load and is tracked openly in the acceptance matrix.

## Engineering documentation

- [Release report and acceptance matrix](./docs/releases)
- [Architecture, installation, network/security, sizing](./docs/deployment)
- [Runbook, incident response, backup/DR, control modes](./docs/operations)
- [Backend audit and remediation](./docs/backend/BACKEND-AUDIT-AND-REMEDIATION.md)
- [Mining problems research](./docs/research/MINING-PROBLEMS-AND-MINEOS.md)
- [Engineering audit and verification](./ENGINEERING-AUDIT.md) · [proof coverage](./ENGINEERING-PROOF-COVERAGE.md)

## Stack

**Frontend:** React 18 · TypeScript 5.7 · Vite 5 · Tailwind 3 · Zustand 5 ·
React Router 6 · ECharts 5 · `@xyflow/react` 12 · Framer Motion 11 · Vitest · Playwright
**Backend:** Node 22 · Fastify 5 · Zod · PostgreSQL 16 (`pg`) · Temporal client · nginx 1.27

## Demonstration boundaries and honest limits

- The Kestrel Ridge site is fictional; geometry and nameplate values are synthetic. Demo data is labelled as such in the UI.
- No functional-safety, cyber-security or regulatory certification is claimed. This is not a validated safety system.
- Device control is **gateway-acknowledged only**: MINE OS distinguishes command issued → gateway acknowledged, but does not claim device feedback or verified physical state. Physical control requires site commissioning with interlocks and feedback proving.
- Forecasts and simulation outputs are deterministic model results requiring engineering validation and field calibration.
- ML components are advisory-only scaffolding; no trained artifacts are shipped.
- The pilot release documentation records exactly what is tested, what needs customer infrastructure and what needs physical commissioning.

## License

Demonstration and pilot code. No production warranty or operational fitness is
implied; deployment requires the site commissioning described in the
deployment documentation.
