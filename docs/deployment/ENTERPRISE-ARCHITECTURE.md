# MINE OS Enterprise Architecture

_On-premises, single-site-first deployment of MINE OS on mining-site infrastructure.
Status: package implemented and drilled on a Linux-container stack (Docker Desktop host);
the "clean Linux server" install step itself is documented but was not executed on bare metal here._

## 1. Design principles

1. **Runs at the mine.** One server inside the site network; no public-internet dependency for local operation.
2. **PostgreSQL is the source of truth.** No browser-local persistence for operational records.
3. **OT is never exposed.** Equipment is reached only through approved industrial gateways, read-only by default.
4. **Fail closed.** Missing identity, missing DB, unacknowledged commands or rejected telemetry never silently "succeed".
5. **Recoverable.** Verified backup/restore, durable outbox, restart-safe state.
6. **Installable.** Scripted, repeatable, non-destructive install/upgrade/rollback/uninstall.

## 2. Components

| Layer | Component | Technology | Verified |
|---|---|---|---|
| Users | Control room, engineering, management, auditor roles | Browser (site LAN) | RBAC tested (API) |
| Presentation | SPA served by nginx, same-origin reverse proxy `/api` | React + Vite, nginx:1.27-alpine | Built + served in drill |
| Application | REST API + auth + RBAC + audit + telemetry ingestion | Fastify 5 (Node 22) | 27/27 tests |
| Persistence | Operational database | PostgreSQL 16 | Real-DB suite |
| Async | Workflow outbox + relay | Temporal client (optional) | Relay tested with fake starter |
| Identity | OIDC (RS256) and/or API keys | Any OIDC provider | Local IdP stand-in only |
| Monitoring | `/health`, `/ready`, `/metrics` (Prometheus) | Built-in | Tested |
| Industrial | Gateway HTTP contract (read + `/control`) | Site-commissioned gateway | Template gateway only |
| Backup | `deploy/backup.sh` (pg_dump + checksum) | Postgres tooling | Restore drilled |

## 3. Network boundaries

See `NETWORK-AND-SECURITY.md` for firewall detail. Summary:

- **Enterprise IT / remote admin** → reaches only the SPA port (8080, TLS fronted) through the site firewall/VPN.
- **MINE OS application network** (Docker `app`) → SPA ↔ API.
- **Data network** (Docker `data`, `internal: true`) → API ↔ PostgreSQL only; no host exposure.
- **Industrial OT network** → isolated; MINE OS reaches equipment only via approved gateways; default read-only.
- **Optional cloud** → outbound-only sync/backup (never inbound control).

## 4. Architecture diagram

```
                        Mining-site users (LAN / VPN)
                        ┌──────────────┐
                        │ Control room │  Engineering  Management  Auditor
                        └──────┬───────┘
                 HTTPS (site firewall / reverse proxy, TLS)
                               │
┌──────────────────────────────▼─────────────────────────────────┐
│ MINE OS server (Docker Compose)                                  │
│                                                                 │
│   edge network ── web (nginx :8080) ── /api ── app network       │
│                     │                          │                │
│                     │                    api (Node :8787)       │
│                     │                     │      │              │
│                     │              data network  │ outbox/relay │
│                     │                     │      ▼              │
│                     │                db (PostgreSQL 16)  Temporal│
│                     │                     │     (optional,      │
│                     │              pgdata volume  separate host) │
│                     │                                          │
│   prometheus (optional profile, 127.0.0.1) ◄── /metrics          │
└────────────────────────┬───────────────────────────────────────┘
                         │  approved industrial gateway path
                         │  (HTTPS, site firewall allows API→gateway)
              ┌──────────▼───────────┐
              │ Industrial gateway    │  ← site-commissioned
              │ (Modbus/OPC UA/MQTT   │
              │  bridge, interlocks)  │
              └──────────┬───────────┘
                         │
        Sensors · pumps · generators · feeders · inverters · valves
                         │
                  Industrial OT network (safety-critical)

Optional cloud: outbound-only backup/telemetry sync; never inbound control.
```

## 5. Deployment model

- Single host, Docker Compose (`docker-compose.production.yml`, driven by `deploy/install.sh`).
- Scaling: API is stateless — add instances behind a proxy when load-test evidence requires it (baseline in `docs/operations/RUNBOOK.md`). Kubernetes is deliberately not introduced: no repository evidence justifies it for a single mine server.
- Multi-site: each mine site runs its own stack (data sovereignty); cross-site aggregation is a separate analytics deployment reading exported data.
- Updates: `deploy/upgrade.sh` (backup → tag rollback → build → migrate → health check → auto-rollback on failure).

## 6. Offline behaviour

| Failure | Behaviour |
|---|---|
| Internet down | No impact on site operation (no public dependency at runtime). OIDC login needs the IdP: deploy the IdP on-site or use API keys for offline operation. |
| Gateway down | Last known data ages visibly (freshness/staleness); no fabricated live values; control commands fail closed. |
| API down | SPA shows explicit errors; no silent fallback to mock data; Docker restarts it (`unless-stopped`). |
| Database down | `/ready` 503; API returns structured errors; restarts and reconnects automatically (verified ~3s recovery after a DB restart). |
| Power loss | Volumes persist on disk; containers restart on boot (Docker restart policy); outbox resumes after leases expire. |
