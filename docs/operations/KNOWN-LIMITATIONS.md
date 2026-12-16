# MINE OS — Known Limitations Register

_Updated 2026-12-16. Every entry states what is NOT proven. Do not remove
entries without evidence replacing them._

## Requires external infrastructure (implemented, not verifiable here)
- **Real OIDC provider round-trip** (Keycloak/Entra/Auth0): PKCE + nonce flow is unit-tested against a mocked token endpoint and the API verifies real RSA JWTs (JWKS over local HTTP). A vendor round-trip needs a deployed IdP. Configuration: `AUTHENTICATION.md` §2.
- **Point-in-time recovery**: documented; WAL archiving not configured in this environment. `pg_dump`-based restore is drilled (≈6 s RTO on the drill DB).
- **Temporal cluster**: the outbox relay is tested against a fake starter; a real Temporal server is not part of this repo/environment.
- **TLS termination, HSTS at the edge, WAF**: reverse-proxy configuration is documented (`DEPLOYMENT.md` §4) but not deployed here.
- **Managed Postgres HA/failover**: tested against a single local Postgres 16 container only.
- **GitHub Actions CI**: workflow added (`.github/workflows/ci.yml`); it cannot run in this environment — the same commands pass locally, including the Postgres-backed suite against a local Postgres 16.
- **Container image build**: Dockerfile is lint-reviewed but the image was not built in this environment.

## Requires physical site commissioning
- **Real device control**: read & control mode dispatches to a gateway `/control` endpoint; only the template gateway (records + acknowledges, no plant) has been exercised. A commissioned site gateway with interlocks, feedback proving, and mapped points is required before any physical claim. Command states (submitted → accepted → delivered → device acknowledged → physically verified) collapse to "accepted" today: MINE OS mirrors local state on gateway acknowledgement, not on device feedback.
- **Generator/pump/feeder field calibration**: simulation values are model outputs, not field truth.
- **Modbus/OPC UA/MQTT bridging**: the gateway bridge is the site's integration responsibility.

## Not implemented
- **ML training/inference**: advisory-only scaffolding; no trained artifacts exist.
- **Scheduled SPA token refresh UI notification**: silent refresh runs via TokenManager, but the UI does not yet re-render on background token change events (expiry prompts appear on next interaction).
- **Redis-based rate limiting**: the Postgres limiter has a measured per-actor contention ceiling (§RUNBOOK 6). Sharding or Redis is not implemented.
- **Dependency majors**: zod v4, react-router v7, echarts upgrades are pending (tracked advisories: 4 production, requiring majors). Mitigations: 256 KiB body cap, no user-controlled redirect targets, operator-controlled chart labels.
- **Sites CRUD API**: `/sites` is read-only discovery; site provisioning happens implicitly on first investigation create (or via direct DB insert).
- **Refresh-token reuse detection**: depends on IdP settings (documented as required in `AUTHENTICATION.md`).
- **Frontend audit-log paging beyond the first 50 entries**: the audit viewer loads one page.

## Architectural notes / residual risks
- **Rate-limit storage as a bottleneck** (measured): single-actor throughput ~40 req/s with the Postgres limiter (RUNBOOK §6).
- **In-memory SPA state for simulations**: by design; exports are the durability path for simulation data.
- **legacy API keys without a site list get all-sites access** (backward-compatible default; configure explicit `sites` arrays in production).
- **audit_log append-only by convention**: production should revoke UPDATE/DELETE from the application role (BACKUP-DR §6).
- **XSS → token theft** remains the fundamental SPA residual: tokens live in sessionStorage; CSP at the edge and short token lifetimes are the mitigations.
- **No pen test has been performed**; this register is not a security certification.
