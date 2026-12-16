# Known Limitations (Deployment Package)

_Register for this packaging pass. Earlier registers remain in
`docs/operations/KNOWN-LIMITATIONS.md` and are incorporated by reference.
Nothing is removed without evidence._

## Requires customer infrastructure
- **Bare-metal Linux install**: the installer was executed under Git Bash against Docker Desktop (Linux containers) and syntax-checked in WSL; `install.sh`'s OS-specific checks (port scan via `ss`, `/proc/meminfo`) were skipped on Windows (`MINEOS_SKIP_OS_CHECK=1`). A clean Ubuntu/RHEL host install is pending.
- **TLS termination / WAF / HSTS at the edge**: documented nginx config; not deployed.
- **Real IdP round-trip** and **Temporal cluster**: interfaces verified against local stand-ins only.
- **PITR**: requires WAL archiving or managed Postgres; not executed.
- **HA failover**: not tested (single container Postgres).
- **Prometheus/Grafana**: compose profile provided; not deployed in the drill.
- **Image scanning + SBOM**: recommended in CI; not run here.
- **Docker image build on CI**: the GitHub Actions workflow builds the SPA/API code and tests, not the container images.

## Requires physical site commissioning
- Device feedback, interlock proving, gateway `/control` point mapping, field calibration, safety case. MINEOS mirrors state on gateway acknowledgement, not verified device state.

## Not implemented (software)
- Database RLS (site isolation is enforced in the application layer by every query + tests).
- Site CRUD/administration API (`/sites` read-only; provisioning implicit or SQL).
- Telemetry polling from the gateway by the server (the gateway/SPA pushes; server-side scheduled polls are not implemented).
- Grafana dashboards as code.
- Dependency majors (zod v4, react-router v7, echarts) pending.
- Automatic alert delivery (Prometheus rules are documented, not deployed).
- Browser E2E (Playwright) against the production SPA/API stack in this pass (existing Playwright config retained; suite not run here).

## Operational notes
- `.env.production` is the only copy of generated DB credentials unless copied to secret storage.
- Backup retention defaults to 30 files; tune per site policy.
- The rate limiter's per-actor contention ceiling (~40 req/s, single actor) is measured and documented; sharding/Redis is not implemented.
- PowerShell `>` redirect corrupts binary dumps on Windows hosts; use the provided bash scripts or `cmd /c`.
