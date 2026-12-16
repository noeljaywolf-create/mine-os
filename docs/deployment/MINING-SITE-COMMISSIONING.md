# Mining-Site Commissioning

_Operational workflow for the first real mining-site install. Extends the
checklist in `SITE-COMMISSIONING-CHECKLIST.md` with the process view._

## Roles during commissioning
Site engineer (physical), MINE OS engineer (software), site administrator
(access), electrical/mechanical authority (equipment), safety officer (control).

## The 15-step workflow

| # | Step | How | Evidence to keep |
|---|---|---|---|
| 1 | Site creation | First investigation create with the site id (or admin SQL insert into `sites`). The id must match the mine's internal naming. | `GET /sites` output |
| 2 | Site administrator setup | Issue an admin-role credential scoped to the site (OIDC claim or API key); store in the site password manager. | Signed access record (not the key) |
| 3 | Equipment registration | `POST /devices` for each pump/generator/feeder/etc with `externalKey` = asset tag. | Device list export |
| 4 | Gateway registration | Telemetry → Quick Connect; gateway URL + certificate; firewall allowlist API→gateway only. | Gateway `/health` output |
| 5 | Device identification | Match each gateway tag to a registered device (`externalKey`). | Mapping table |
| 6 | Sensor mapping | Map tags → sensors/units in site config; verify against PLC/HMI. | Config file version hash |
| 7 | Telemetry validation | Compare live values with local gauges; ingest a batch; verify duplicates and rejects. | `POST /telemetry` response, `GET /telemetry` sample |
| 8 | Time synchronisation | NTP on server and gateway; verify observedAt within 5 min of server time. | `timedatectl`, sample timestamps |
| 9 | Communication health | Disconnect a tag/ gateway; verify stale display (not live), backoff retries; reconnect. | Screenshots/logs |
| 10 | Equipment status verification | Compare pump/feeder status in MINE OS with physical/local panels. | Signed spot-check sheet |
| 11 | Simulation calibration | Enter site curves/pipes/sumps; compare forecasts to observed; record deviations. | Calibration report |
| 12 | Backup validation | `deploy/backup.sh`, then restore on a scratch copy; verify. | Restore log + row counts |
| 13 | User access verification | Sign in as each role; verify a forbidden action is refused (403) and cross-site access denied. | Test log |
| 14 | Operator training | Control-room walkthrough, roles, alerts, honest limits (no fake live data). | Attendance sheet |
| 15 | Acceptance sign-off | UAT against `PRODUCTION-ACCEPTANCE-TESTS.md` + this workflow. | Signed acceptance |

## Command state model (must not be collapsed)

1. **Command issued** — operator action recorded (control intent).
2. **Command acknowledged** — gateway returned `accepted:true`.
3. **Device feedback** — gateway read-back shows the device changed.
4. **Verified equipment state** — independently confirmed (panel, field inspection, flow/pressure evidence).

MINE OS today implements 1–2 and mirrors the model only on 2. Steps 3–4 require
gateway feedback tags and commissioning. Do not report control success from an
acknowledgement alone.

## Control go-live gate (any site)

Written site authorization + procedure + safety case · interlocks proven by the
site · feedback tags proven · read & control enabled per role · non-destructive
test command audited · rollback/disable procedure documented.

## Time estimate framework

Software install and verification: half a day to one day. Identity/network/TLS
with the customer: one to three days depending on the site's IT. Equipment and
gateway mapping: scales with the number of devices and available tag lists.
Control commissioning: only after the read path is proven, per device class.
These are planning ranges, not quotations.
