# Site Commissioning Checklist

_Complete by an engineer on site. **Software installation** steps are performed
with `deploy/install.sh`; **physical equipment commissioning** steps require the
site's electrical/mechanical authority and are never done by MINE OS alone.
Tick only what has been verified; attach evidence (screenshot, log, measurement)._

## A. Software installation
- [ ] Server meets requirements (`SERVER-SIZING.md`); Docker + Compose installed.
- [ ] `deploy/install.sh` completed; `/ready` returns `storeReachable:true`.
- [ ] Admin API key stored in the password manager; `.env.production` backed up to secret storage.
- [ ] TLS termination configured in front of the SPA port (site proxy).
- [ ] `deploy/backup.sh` runs and the checksum verifies; cron scheduled; off-host copy configured.
- [ ] Restore drill completed on a non-production copy (`restore.sh`).
- [ ] `deploy/upgrade.sh` and `rollback.sh` rehearsed.
- [ ] Monitoring scrape configured; `/metrics` reachable with the admin key.
- [ ] Server time synchronised (NTP/chrony) and timezone confirmed.

## B. Identity and access
- [ ] IdP client registered (public PKCE) or API keys issued per person/integration.
- [ ] Roles assigned per person (least privilege); site allowlists set.
- [ ] Sign-in tested per role; unauthorized site access returns 403 (verified).
- [ ] Read-only executive account and auditor account created (if required).
- [ ] Offline access decision documented (on-site IdP vs API keys).

## C. Site and equipment registration
- [ ] Site id/name registered (matches the mine's internal naming).
- [ ] Equipment inventory registered as devices (`POST /devices`, externalKey mapped to asset tags).
- [ ] Each device maps to exactly one site and one equipment record (spot-checked).

## D. Industrial gateway connection (read-only first)
- [ ] Gateway reachable from the server (firewall allowlisted, certificate trusted).
- [ ] `GET /health`, `/catalog`, `/samples/latest` verified manually.
- [ ] SPA Telemetry Quick Connect succeeds; tags map to the correct sensors.
- [ ] Live values sane versus local gauges/PLC HMI (spot-check ≥3 points per class).
- [ ] Stale/missing data behaviour observed (disconnect a tag → shows stale, not fake live).

## E. Telemetry verification
- [ ] Real samples ingested via `POST /telemetry`; `GET /telemetry` returns them.
- [ ] Duplicate delivery does not double-count (replay shows `duplicates`).
- [ ] Cross-site device rejected.
- [ ] Clock skew check: timestamps within 5 minutes of the server clock.
- [ ] Retention job tested: `npm run db:retention --workspace=@mine-os/api`.

## F. Simulation calibration
- [ ] Hydraulic model inputs (curves, pipes, sumps) entered for this site.
- [ ] Forecasts compared with observed levels/flows; calibration documented.
- [ ] Deviations understood and recorded (no silent tuning).

## G. Control (only if the site has approved it)
- [ ] Written site authorization, procedure and safety case for any control.
- [ ] Gateway `/control` mapped to real points with interlocks verified by the site.
- [ ] Feedback tags exist and are proven before enabling read & control.
- [ ] Operational mode + read & control enabled per role, tested with a non-destructive device.
- [ ] Audit entries verified for the test command.
- [ ] Rollback/disable procedure documented.

## H. User acceptance & handover
- [ ] Users trained (control room, engineering, admin); roles demonstrated.
- [ ] UAT scenarios executed and signed by the site representative.
- [ ] Incident/contact procedure and escalation documented.
- [ ] Handover pack delivered: credentials (via secret storage), this checklist, runbooks.

Sign-off: ________________ (site engineer) ___ (MINE OS engineer) Date: ______
