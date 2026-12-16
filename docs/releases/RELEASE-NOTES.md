# MINE OS Enterprise Pilot v1.0.0-rc1 — Release Notes

_Status: **release candidate, not tagged**. Acceptance items remain open (see
`RELEASE-ACCEPTANCE-MATRIX.md`); per release policy an unverified build is not
labelled or tagged as a release._

## Highlights

- **Installable on-premises package**: production Compose stack (API, SPA/nginx,
  PostgreSQL) with segmented networks, read-only non-root containers and no
  published database/API ports.
- **Complete operator lifecycle**: `install.sh`, `upgrade.sh` (auto-backup,
  rollback tagging, health gate, auto-rollback), `rollback.sh`, `backup.sh`,
  `restore.sh` (checksum-verified), `uninstall.sh` (data-preserving).
- **Industrial telemetry**: server-side device registry and telemetry ingestion
  with site isolation, duplicate protection and retention.
- **Durable workflow starts**: PostgreSQL outbox + lease-claimed Temporal relay
  with backoff and dead-letter.
- **Enterprise identity**: OIDC RS256 (JWKS rotation aware) + machine API keys,
  site discovery, silent refresh, PKCE + nonce, token-exact role mapping.
- **Observability**: `/health`, DB-aware `/ready`, admin-only Prometheus
  `/metrics`, structured requestId logs, audit trail; Prometheus deployment
  verified scraping.
- **Backup/DR**: verified backup + restore drill; documented PITR path.

## Upgrade notes

- From the previous milestone: additive schema only (devices, telemetry,
  workflow outbox). Old code ignores new tables.
- `.env.production` is generated once by `install.sh`; back it up to secret
  storage. Losing it loses access to the existing database volume.

## Verification summary

| Area | Result |
|---|---|
| API tests | 27/27 pass (+1 Postgres-gated) |
| Frontend tests | 156/156 pass |
| Typecheck / builds | clean; SPA production build passes |
| Packaged-stack browser E2E | flaky under full-suite load (see acceptance matrix) |
| Power-loss recovery | PASS, ready in 18.1 s |
| Gateway outage drill | 9/9 PASS |
| TLS certificate drill | 4/4 PASS |
| Backup → restore | PASS (checksum verified, data verified) |
| Install → upgrade → rollback → uninstall → reinstall | PASS |
| Prometheus scrape of `/metrics` | PASS (`health=up`) |

## Known limitations

See `KNOWN-LIMITATIONS.md` (release) and `docs/deployment/KNOWN-LIMITATIONS.md`.
