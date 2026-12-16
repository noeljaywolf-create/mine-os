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

Playwright 1.64.1 / Chromium, `E2E_BASE_URL=http://127.0.0.1:18080` against the production Compose stack:

- Full suite run 1: **27/28**, run 2: **22/28**; four-spec rerun (engineering, intelligence, responsiveness, operations-desk): **23/24**. Final numbers are in `RELEASE-ACCEPTANCE-MATRIX.md`.
- Failures are **flaky and non-deterministic between runs** (the same test passes alone or in a smaller run and fails in the full run), pointing at timing under load rather than a reproducible product defect. Screenshots and error contexts are under `test-results/`.
- The suite now starts from the correct signed-in state (harness fixed in this pass).
- Honest status: E2E is **not a green gate** yet; it is an open release item. It does not block the pilot because it exercises UI flows already covered by the 156 unit/integration tests, but it must be stabilized before a final release.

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

Bare-metal Linux install · host reboot · disk exhaustion · Grafana/alerting deployment · image signing · real IdP · PITR · HA failover · stable green E2E gate · physical device commissioning.

## 12. Go / No-Go

**CONDITIONAL GO** for a software pilot at a mining site:

- Go for: installation, persistence, backup/restore, upgrade/rollback, telemetry ingestion, read-only operations, simulation, training.
- Conditions: bare-metal install performed on the customer's server; TLS and IdP completed with the customer's infrastructure; commissioning checklist executed; E2E stabilized; disk-exhaustion and host-reboot drills scheduled before production use.
- **No-Go** for physical control claims: device feedback, interlocks and verified equipment state remain commissioning requirements (command state 1–2 only today).
