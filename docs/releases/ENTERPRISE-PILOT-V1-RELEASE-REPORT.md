# MINE OS Enterprise Pilot v1.0.0-rc1 — Release Report

_Date: 2026-12-16. Starting commit: `f35bfd3`. Final commit: this commit (see `git log`)._
_Environment: Windows 11 host with Docker Desktop (Linux containers), PostgreSQL 16, Node 22/24._
_Release recommendation: **CONDITIONAL GO** (software pilot at a site with the conditions in §7)._
_No Git tag was created: release policy tags only after acceptance criteria are met (see the matrix)._

## 1. What this pass changed

| Area | Change |
|---|---|
| E2E harness | `e2e/session.setup.ts` + Playwright setup project: the suite now seeds the explicit demo sign-in session (the /app gate added earlier) via storageState. `operations-desk` assertion updated for current UI copy. |
| Power-loss drill | Abrupt `docker compose kill` (all containers incl. DB), restart, recovery timing recorded (§4). |
| Gateway outage drill | New `scripts/gateway-outage-drill.mjs`: disconnect → no fake liveness; reconnect → backlog deduplicated, fresh samples accepted (§5). |
| TLS certificate drill | New `scripts/tls-cert-drill.ts` + generated certs: untrusted / trusted-valid / expired / SAN-mismatch (§6). |
| Observability deployment | Prometheus profile deployed and verified scraping the API (§8). |
| Supply chain | New `scripts/generate-sbom.mjs` → CycloneDX SBOM; Docker Scout SARIF scans of both images saved in this directory. |
| Release metadata | Root and API package versions set to `1.0.0-rc1`; local images tagged `mine-os-api:1.0.0-rc1`, `mine-os-web:1.0.0-rc1`. |

## 2. Release artifacts

| Artifact | Location / tag | Status |
|---|---|---|
| API image | `mine-os-api:1.0.0-rc1` (776 MB) | Built locally |
| Web image | `mine-os-web:1.0.0-rc1` (79 MB) | Built locally |
| Compose package | `docker-compose.production.yml` + `.env.production.example` | In repo |
| Installer lifecycle | `deploy/*.sh` | In repo |
| SBOM | `docs/releases/SBOM.cdx.json` (CycloneDX 1.5, 542 components: 253 runtime / 289 dev) | Generated |
| Image scans | `docs/releases/image-scan-api.sarif`, `image-scan-web.sarif` | Generated |
| Migration package | `apps/api/db/schema.sql` + `apps/api/src/migrate.ts` (`npm run db:migrate`) | In repo |
| Release notes | `docs/releases/RELEASE-NOTES.md` | In repo |
| Acceptance matrix | `docs/releases/RELEASE-ACCEPTANCE-MATRIX.md` | In repo |
| Git tag | **not created** (policy: tag after acceptance) | Deferred |

## 3. Regression results (executed this pass)

- API suite: **27/27 pass** (+1 Postgres-gated skip). The Postgres suite, including the new telemetry SQL, passed against a real PostgreSQL 16 container.
- Frontend suite: **156/156 pass** (full run, earlier in this milestone chain; no frontend source changed in this pass apart from the e2e harness).
- Typecheck: root and API clean. SPA production build: passes.

## 4. Power-loss / reboot recovery (executed)

Method: with a workflow start durably enqueued (Temporal deliberately unreachable), all containers were SIGKILLed (`docker compose kill`) at 15:22:36 to simulate abrupt power loss, then restarted.

| Measurement | Result |
|---|---|
| Recovery to `/ready` (DB reachable) | **18.1 s** |
| Investigation record after crash | Intact (`Power-loss outbox drill v1`) |
| Outbox row | Still `pending`, attempts 1 → 2 after restart, exactly 1 row (no loss, no duplicate) |
| Database integrity | Postgres WAL recovery clean; queries and writes succeed |

Host reboot was not performed (would disrupt the environment); the container-level kill exercises the same crash-consistency path for the DB.

## 5. Gateway disconnection (executed)

`node scripts/gateway-outage-drill.mjs` against the packaged stack:

```
PASS device registered
PASS online batch accepted
PASS disconnected gateway does not refresh lastSeen (no fake liveness)
PASS stored samples keep original observedAt (not relabelled live)
PASS buffered backlog on reconnect is deduplicated
PASS no duplicate rows in history
PASS fresh sample after reconnect accepted
PASS lastSeen advances after reconnect
PASS unregistered device rejected (422)
GATEWAY DRILL: ALL CHECKS PASSED
```

## 6. Certificate expiry drill (executed)

Real HTTPS JWKS server with generated certificates; trust via `NODE_EXTRA_CA_CERTS` only (never disabled):

```
PASS untrusted self-signed cert: expected=deny observed=deny
PASS trusted valid cert (recovery after replacement): expected=accept observed=accept
PASS expired cert (even when trusted): expected=deny observed=deny
PASS hostname mismatch (trusted): expected=deny observed=deny
```

Operator diagnostics: a TLS failure surfaces as a denied request (401) and the verifier denies on any discovery/JWKS error; the failing endpoint is visible in the API logs. Certificate replacement is verified by the second case.

## 7. Packaged-stack browser E2E (executed, PARTIAL)

Playwright 1.64.1 / Chromium, `E2E_BASE_URL=http://127.0.0.1:18080` against the production Compose stack.

**Root cause (found from failure snapshots):** the failing assertions read values that only appear after the app's background engineering analysis finishes. The main area was still showing "Calculating engineering results" when the fixed 10s expect timeouts expired. Under sustained load the analysis can take minutes; when run alone it completes quickly. This is a synchronization defect in the specs, not a product logic bug.

**Fixes applied (commit in this pass):** a shared `e2e/settle.ts` waits on the app's real pending-calculation state; Mission Control tests wait for the workspace tabs; the operations-desk flow was synchronized; the forecast tests keep bounded waits on the actual proof element (150s) with adequate per-test timeouts. No retries, no skipped tests, no disabled assertions were introduced.

**Results after the fix:** full-suite runs 26/28 and 25/28 (was 22–27/28). The three analysis-heavy forecast tests remain intermittent under sustained load and pass individually. Honest status: **the E2E gate is improved and root-caused but not yet green**; it stays out of the release gate until it is stable.

## 8. Observability (executed)

```
docker compose --profile monitoring up -d prometheus
GET http://127.0.0.1:9090/api/v1/targets
target: http://api:8787/metrics health=up lastError=
```

Prometheus is scraping the API's admin-authenticated `/metrics` over the internal network. Grafana dashboards and Alertmanager rules are **not deployed** (documented in `RUNBOOK.md`; blocked on additional infrastructure).

## 9. Security (this pass)

Executed: SBOM generation, image scans, TLS certificate validation drills, JWT/JWKS rotation tests, nonce/PKCE tests (earlier), dependency audit.

Image scan summary (Docker Scout, SARIF level mapping: error = high/critical):
- `mine-os-api:1.0.0-rc1`: 57 vulnerabilities across 16 packages (37 error-level, 20 warning, 1 note).
- `mine-os-web:1.0.0-rc1`: 199 vulnerabilities across 21 packages (87 error-level, 83 warning, 26 note, 3 none).

Triage posture: most findings are in base-image OS packages (alpine/nginx/node) and are mitigated by the deployment posture (no public exposure, read-only non-root containers, dropped capabilities, internal networks). They are **not fixed in this release** and are listed as known limitations. Dependency advisories: 4 production, requiring majors.

Not executed (blocked): image signing/provenance, registry publishing, real IdP round-trip, pen test.

## 10. Installation evidence

Full sequence executed on the packaged stack this milestone chain: install → restart API/web → restart DB (~3 s recovery) → backup → restore (checksum-verified) → upgrade → rollback → uninstall (data preserved) → reinstall (same record). Exact commands and outputs are recorded in `UPGRADE-AND-ROLLBACK.md`, `BACKUP-AND-DISASTER-RECOVERY.md` and the commit messages.

## 11. Outstanding acceptance tests

Bare-metal Linux install (blocked in this environment: WSL has Docker integration disabled and no passwordless sudo) · host reboot · Grafana/alerting deployment · image signing · real IdP · PITR · HA failover · stable green E2E gate · physical device commissioning.

## 11a. Release gate

`node scripts/release-gate.mjs` was executed and exits **0 (PASS)**: typechecks (root/API/core-runtime), API tests, full frontend Vitest, SPA + API builds, Compose config validation, bash syntax of all deploy scripts, dependency advisory ceiling (0 critical, 2 high, 2 moderate), image-scan error-level ceiling (124 of 150), and required release documentation presence. A PASS means no regression against the accepted baseline with documented ceilings, not zero findings.

## 11b. Disk exhaustion drill (executed, PARTIAL)

Isolated 128 MB tmpfs PostgreSQL filled to 100% via an unlogged table: API reads and writes returned structured `500 INTERNAL_ERROR` envelopes with requestIds (reads fail because the Postgres rate limiter writes on every request), telemetry ingestion was refused (never silently accepted), logs recorded the Postgres `No space left on device` error per request, and `/ready` still returned 200 (it probes the connection, not write capacity). `TRUNCATE` of the filler itself failed at 100% full, so space could not be freed through SQL; recovery requires restoring capacity externally (extend the volume / free logs or backups), which the fixed-size tmpfs cannot simulate. Documented operationally: alert on disk usage well before 100%.

## 12. Go / No-Go

**CONDITIONAL GO** for a software pilot at a mining site:

- Go for: installation, persistence, backup/restore, upgrade/rollback, telemetry ingestion, read-only operations, simulation, training, and an automated release gate that passes.
- Conditions: bare-metal install performed on the customer's server (blocked only by this environment); TLS and IdP completed with the customer's infrastructure; commissioning checklist executed; the remaining browser E2E instability resolved; disk-exhaustion recovery and host-reboot drills scheduled before production use.
- **No-Go** for physical control claims: device feedback, interlocks and verified equipment state remain commissioning requirements (command state 1–2 only today).
- No Git tag is created: the acceptance matrix still contains BLOCKED/PARTIAL rows by policy.
