# Release Acceptance Matrix — Enterprise Pilot v1.0.0-rc1

_Status legend: **PASS** executed here · **PARTIAL** executed with a bounded scope ·
**BLOCKED** requires customer/external infrastructure or hardware · **FAIL** executed and failed._
Nothing unexecuted is marked PASS.

| Area | Item | Status | Evidence |
|---|---|---|---|
| Install | Production images build | PASS | api 776 MB, web 79 MB (`mine-os-api:local`, `mine-os-web:local`) |
| Install | Stack starts, all healthy | PASS | api/web/db healthy; SPA 200; `/api/ready` via proxy |
| Install | Repeat install (idempotent, keeps data) | PASS | `install.sh` rerun kept `.env.production` + volume |
| Install | Bare-metal Linux install | BLOCKED | No bare-metal host: scripts run under Git Bash + Docker Desktop (Linux containers); syntax checked in WSL Ubuntu 24.04 |
| Upgrade | `upgrade.sh` with backup + health gate | PASS | ready afterwards |
| Upgrade | `rollback.sh` | PASS | retagged and ready; record intact |
| Install | Uninstall (keeps data) → reinstall | PASS | same record after reinstall |
| Recovery | Abrupt `docker compose kill` (power-loss analogue) | PASS | ready in **18.1 s**, record intact |
| Recovery | Outbox survives crash | PASS | row pending, attempts 1→2, single row (no loss/dup) |
| Recovery | Host reboot | BLOCKED | Would disrupt the environment; container-level kill executed instead |
| Backup | `backup.sh` + checksum | PASS | dump + `.sha256` |
| Backup | `restore.sh --yes` | PASS | checksum OK; post-backup record gone; rows verified; stack ready |
| Backup | PITR | BLOCKED | Requires WAL archiving / managed Postgres |
| Gateway | Outage: no fake liveness, stale timestamps preserved | PASS | drill: lastSeen unchanged, observedAt preserved |
| Gateway | Reconnect: backlog deduplicated, fresh accepted | PASS | drill: duplicates=2, rows unchanged, lastSeen advances |
| Gateway | Invalid device rejected | PASS | 422, nothing written |
| Disk | Disk exhaustion | PARTIAL | Executed on an isolated 128 MB tmpfs Postgres: at 100% full, API reads and writes return structured 500s (the shared Postgres rate limiter writes on every request), telemetry is refused (never silently accepted), logs carry the Postgres error + reqId, `/ready` stays 200 (connection-only check). `TRUNCATE` of the filler failed at 100% full, so recovery required external capacity restoration and could not be demonstrated inside the fixed-size tmpfs. |
| Gate | Automated release gate | PASS | `node scripts/release-gate.mjs` exit 0: typechecks, API + frontend tests, SPA/API builds, compose config, bash syntax, advisory/scan ceilings, documentation presence |
| TLS | Untrusted certificate denied | PASS | drill case 1 |
| TLS | Trusted valid certificate accepted (replacement/recovery) | PASS | drill case 2 |
| TLS | Expired certificate denied even when trusted | PASS | drill case 3 |
| TLS | Hostname mismatch denied | PASS | drill case 4 |
| E2E | Packaged-stack Playwright suite | PARTIAL | Root cause fixed for the tab race (`settle()` waits on the app's real pending-calculation state); after the fix the full suite yields 25–26/28, with only the analysis-heavy forecast tests still intermittent under sustained load (they pass when run individually). Not yet a green gate. |
| Security | SBOM generated | PASS | `docs/releases/SBOM.cdx.json` (542 components) |
| Security | Container image scan | PASS (findings recorded) | Scout SARIF in `docs/releases/`; triage in the release report |
| Security | Dependency audit | PASS (findings recorded) | 4 prod advisories requiring majors |
| Security | Image signing / provenance | BLOCKED | Signing key/registry not available |
| Observability | Prometheus deployed and scraping | PASS | target `http://api:8787/metrics` health=up |
| Observability | Grafana dashboards | BLOCKED | Not installed; RUNBOOK dashboard layout documented |
| Observability | Alert rules deployed | BLOCKED | Rules defined in RUNBOOK §2; no Alertmanager deployed |
| Identity | Real IdP round-trip | BLOCKED | No customer IdP/credentials; local stand-in tests only |
| Regression | API suite | PASS | 27/27 (+1 Postgres-gated skip); Postgres suite passes with real DB |
| Regression | Frontend suite | PASS | 156/156 |
| Regression | Typecheck + SPA build | PASS | clean |
| Industrial | Physical device feedback/verified state | BLOCKED | Requires commissioned gateway + field devices |
| Release | Versioned image tags `1.0.0-rc1` | PARTIAL | Local images tagged `:local`; release tagging executed only when this matrix is accepted |
| Release | Git tag `v1.0.0-rc1` | NOT CREATED | Release policy: tag only after acceptance |

Acceptance decision: **CONDITIONAL GO** for a software pilot with the conditions listed in the release report.
