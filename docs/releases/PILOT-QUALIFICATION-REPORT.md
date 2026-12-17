# Pilot Qualification Report

_Date: 2026-12-17. Baseline `e0722da`; this pass's commits are listed at the end.
Environment: Windows 11 host, Docker Desktop Linux containers, PostgreSQL 16,
Node 22/24, WSL Ubuntu 24.04 (scripts only), Playwright 1.64.1/Chromium._

## 1. What was done in this pass

| Commit | Change |
|---|---|
| `79eeae8` | Resilient rate limiter (shared-store failure → per-instance fallback with explicit degraded policy), capability-based `/ready` (connectivity/read/write/storage), dependency gauges on `/metrics` |
| `3c4192e` | Telemetry resilience drill, deployable alert rules, exhaustion/health documents, four-category acceptance matrix |
| this commit | E2E synchronization fixes (settle on real app state; bounded waits on result elements), analysis-state observability attributes, this report |

## 2. PostgreSQL exhaustion resilience

**Architecture:** Postgres limiter kept as the shared primary (consistent, already
required infrastructure); wrapped in `ResilientRateLimiter` with a bounded
in-memory fallback. Redis was evaluated and **not** introduced: no multi-instance
load evidence justifies another stateful service; the seam allows adding it later.
Single-instance sites may use `RATE_LIMIT_STORE=memory`.

**Policy:** reads continue under the fallback; state-changing requests fail
closed (`503 RATE_LIMIT_STORE_UNAVAILABLE`); authentication is always enforced
before the limiter and never skipped; equipment control is not in this API and
keeps its own fail-closed gate.

**Drill (executed, 128 MB tmpfs Postgres, real limiter):**
```
before fill: status=ready write=True limiter=resilient(postgres)
at 100% full: status=degraded http=200 connectivity=True read=True write=False
READ while full: 200          (previously 500)
WRITE while full: 503 RATE_LIMIT_STORE_UNAVAILABLE (fail-closed)
TELEMETRY while full: 503    (refused)
external capacity restored (filler removed):
after restore: status=ready write=True
WRITE after restore: 201  ·  READ after restore: 200
```
Recovery is immediate once capacity is restored. At 100% full, SQL cannot free
space (TRUNCATE needs WAL) — external capacity restoration is the real procedure.

## 3. Engineering analysis E2E stabilization

Root cause (from failure snapshots): assertions on background-computed values
expired before the app's calculation finished. Fixed with `e2e/settle.ts`
(waits on the app's actual pending-calculation state) and bounded waits on the
actual result elements. No retries, skips or disabled assertions.

**Results:** full-suite runs this pass: **26/28**, **25/28**, **25/28** (previous
pass: 22–27/28). Every failing test passes when run individually (verified this
pass for operations-desk, intelligence and responsiveness). The residual
failures are the analysis-heavy tests under sustained load and remain **open**;
the browser suite stays out of the release gate until this is resolved.

## 4. Telemetry resilience (executed)

`scripts/telemetry-resilience-drill.mjs` → **8/8 PASS**: delayed sample accepted
with its true timestamp (age 120 min, never relabelled live); lastSeen reflects
gateway contact, not sample time; future timestamps rejected; duplicates counted
not stored; reconnection advances lastSeen; 2000 samples ingested (4181 ms,
~478 samples/s); SIGKILL mid-batch → **0 rows** after restart (all-or-nothing).

## 5. Health and degradation

`/ready` now distinguishes connectivity / read / write / storage / limiter /
Temporal (see `docs/operations/HEALTH-AND-DEGRADATION-MODEL.md`). `/health`
remains database-independent. Prometheus alert rules (severity, owner, operator
action) are in `deploy/monitoring/alerts.yml`.

## 6. Mining-site installation qualification

**Not qualified on bare metal.** Attempted: WSL Ubuntu 24.04 exists but Docker
integration is disabled for it and there is no passwordless sudo, so no Docker
daemon is reachable inside Linux. Evidence available: the full installer
lifecycle executed under Git Bash against Docker Desktop Linux containers
(install/upgrade/rollback/backup/restore/uninstall/reinstall, prior pass), and
all bash scripts syntax-checked in WSL Ubuntu. Remaining procedure:
`docs/deployment/SITE-INSTALLATION-GUIDE.md` on a real Ubuntu Server with
Docker installed (network access, sudo).

## 7. Release qualification (four categories)

| Category | Status |
|---|---|
| Automated software checks | **PASS** (`scripts/release-gate.mjs` exit 0) |
| Browser E2E qualification | **PARTIAL** (25–26/28; analysis-heavy tests intermittent) |
| Infrastructure qualification | **PARTIAL** (Compose package drilled; bare metal, TLS edge, IdP, PITR, HA pending) |
| Physical commissioning | **NOT STARTED** (requires a site) |

## 8. Limitations and customer-side requirements

- Bare-metal install, host reboot, real IdP round-trip, TLS at the edge, HA/PITR,
  Grafana deployment and pen test remain customer/infrastructure work.
- The disk drill used a tmpfs database, not the production volume.
- E2E residual instability is an open engineering item.
- Physical control claims remain blocked on commissioned gateways with feedback
  and interlocks.

## 9. Recommendation

**CONDITIONAL GO** for a mining-site software pilot: the platform is
installable, persistent, backup/restorable, upgradeable, site-isolated and
degrades predictably (verified). Conditions: stabilization of the analysis-heavy
E2E tests, bare-metal install on the customer host, customer IdP/TLS, and the
commissioning checklist. **NO-GO** for physical control until site commissioning
provides device feedback and interlocks.
