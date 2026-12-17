# Known Limitations (Enterprise Pilot v1.0.0-rc1)

Consolidates and supersedes nothing: it adds to
`docs/deployment/KNOWN-LIMITATIONS.md` and
`docs/operations/KNOWN-LIMITATIONS.md` (both remain authoritative for their scope).

## Blocked on customer/external infrastructure
- Bare-metal Linux install (installer executed on a Linux-container stack via Docker Desktop instead; OS-specific checks skipped on Windows).
- Real OIDC provider round-trip; external IdP client registration.
- Point-in-time recovery (needs WAL archiving or managed Postgres).
- HA Postgres failover, host reboot test, mail/alerting stack (Alertmanager), Grafana.
- Image signing/provenance and registry publishing.
- Customer TLS certificates and public DNS.

## Blocked on physical site commissioning
- Device feedback and verified physical equipment state; interlocks; gateway `/control` point mapping; calibration against field instruments; safety case.

## Software limitations (honest)
- **Browser E2E instability**: root cause identified (assertions on background-computed results racing fixed timeouts; `settle()` added for the tab race) but the forecast-analysis tests remain intermittent under sustained load (full suite 25–26/28 after the fix; each failing test passes when run individually). The release gate therefore does not include the browser suite yet. This remains an open release item.
- Image scan findings: API image 57 vulnerabilities across 16 packages; web image 199 across 21 (SARIF reports in this directory). Untriaged per package; most are base-image OS packages.
- 4 production dependency advisories requiring major upgrades (zod v4, react-router v7, echarts).
- Single-actor rate limiting caps ~40 req/s with the Postgres limiter (measured; see RUNBOOK §6).
- No database RLS: site isolation is application-enforced with tests.
- Telemetry range/unit validation is minimal (finite values, quality 0..1, future-timestamp rejection); per-device engineering ranges are not implemented.
- No server-side gateway polling: the gateway/SPA pushes data.
- Disk-exhaustion behaviour was drilled on an isolated tmpfs database: at 100% full the API fails closed with structured 500s (reads included, because the shared rate limiter writes per request), telemetry is refused, `/ready` still reports the connection as reachable, and freeing space through SQL is not possible at 100% — external capacity restoration is required. It has not been drilled against the production volume.
- The SPA demo session (localStorage) is not backend authentication; backend identity is separate and enforced by the API.
