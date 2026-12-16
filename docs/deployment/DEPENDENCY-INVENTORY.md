# Dependency Inventory

_Versions verified from the repository lockfile/package.json at packaging time
(2026-12-16). Pinned container tags are what the production stack was built and
drilled with._

## A. Mandatory application dependencies

| Dependency | Version | Purpose | Notes |
|---|---|---|---|
| Node.js | 22 (container `node:22-alpine`) | API runtime | LTS; 24 tested on dev host |
| Fastify | ^5.2.1 | HTTP framework | API |
| zod | ^3.24.1 (resolved 3.25.76) | Validation | Known advisory requires v4 (tracked) |
| pg | ^8.13.1 (resolved 8.23.1) | PostgreSQL driver | |
| @temporalio/client | workspace-resolved | Workflow start/signal | Optional runtime (only when `TEMPORAL_ADDRESS` set) |
| PostgreSQL | 16 (`postgres:16-alpine`) | Persistence | Schema auto-migrated at API start |
| React / React-DOM | pinned in lockfile | SPA | |
| react-router-dom | 6.30.x | SPA routing | v7 advisory tracked |
| Vite | 5.4.x | SPA build | Dev/build only |
| nginx | 1.27-alpine | Static SPA + `/api` proxy | Non-root |
| Docker Engine | 24+ | Container runtime | Host prerequisite |
| Docker Compose | v2 | Orchestration | Host prerequisite |

## B. Optional enterprise infrastructure

| Dependency | Purpose | Status |
|---|---|---|
| OIDC provider (Keycloak/Entra/Auth0/Okta) | Human SSO | Interface verified against local IdP stand-in only |
| Temporal server | Durable workflow execution | Client wiring tested with a fake starter; no cluster here |
| Prometheus v2.55.1 (+ Grafana) | Metrics / dashboards | Compose profile provided; not deployed in drills |
| Managed/HA PostgreSQL | Failover + PITR | Recommended for production; not commissioned |
| Reverse proxy with TLS | HTTPS/HSTS at the edge | Documented nginx config; not executed |
| Object storage (encrypted) | Off-host backups | Documented; local backups drilled |

## C. Industrial integration dependencies

| Item | Detail |
|---|---|
| Gateway HTTP contract | `GET /health`, `GET /catalog`, `GET /samples/latest`, optional `POST /control` |
| Protocol bridging | Site/commissioned gateway responsibility (Modbus TCP, OPC UA, MQTT, vendor REST) |
| Certificate | HTTPS to gateway strongly recommended (mTLS per site policy) |
| Template gateway | `scripts/simple-gateway.mjs` (records + acknowledges control; no plant) |

## D. External services

| Service | Why it is not required for local operation |
|---|---|
| Public OIDC IdP | Can be hosted on-site, or use machine API keys offline |
| Temporal Cloud | Optional; self-hosted Temporal is possible |
| Cloud storage | Only for off-host backup copies |

## E. Development-only dependencies

TypeScript 5.7, tsx 4.19, vite 5, vitest 2, @testing-library, @vitejs/plugin-react, tailwind 3, postcss. Not present in the API production image (`npm prune --omit=dev`).

## Compatibility matrix

| Component | Supported | Tested here |
|---|---|---|
| OS | Linux (x86_64 / aarch64) | Windows host + Linux containers (Docker Desktop); WSL Ubuntu 24.04 for script checks |
| PostgreSQL | 14, 15, 16 | 16-alpine |
| Node | 22, 24 | 22 (images), 24 (host) |
| Docker Compose | v2 (plugin syntax) | v5.6.1 CLI |
| Browsers | Current Chromium/Firefox/Safari | Not browser-tested in this pass |

## Known advisories

`npm audit --omit=dev`: 4 production advisories (echarts XSS, react-router open redirect, zod memory exhaustion). All require major upgrades; mitigations and the migration plan are tracked in `KNOWN-LIMITATIONS.md`. No blind major upgrade was performed.
