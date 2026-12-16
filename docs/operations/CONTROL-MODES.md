# MINE OS — Read-Only and Read & Control Modes

MINE OS supports two device-control postures. Both are configured per
browser/site deployment; neither is ever implied silently — the active
posture is shown in the header banner, on the Energy page, on the
Integrations page, and in Governance.

## The two modes

| | **Read-only** (default) | **Read & control** |
|---|---|---|
| Device buttons (pump start/stop, feeder trip/restore, utility trip/restore, generator connect, battery connect) | Apply to the **simulation scenario only**. Nothing is sent to any gateway or device. Every action is recorded as a `simulated-only` control intent. | The same buttons **dispatch the command to the configured gateway first** (`POST /control`, with a `commandId`) and mirror the change into the simulation **only after the gateway acknowledges**. |
| Gateway outage / rejection | Not applicable (nothing sent) | **Fail-closed**: local state is left unchanged; the intent is recorded as `failed` and the operator is told. |
| Missing prerequisite (test mode, no gateway, insufficient role) | Capability checks still apply to the simulation | Fail-closed with an explicit blocked status (`blocked-not-operational`, `blocked-no-gateway`, `blocked-insufficient-role`); nothing is applied and nothing is dispatched. |
| Enabling | Default on first run | Requires **all** of: Operational mode enabled (Governance), a configured gateway URL (Telemetry & Integrations), and the `scenario.execute` capability for the acting role. Switching back to Test mode automatically downgrades read & control → read-only. |

Operational (test/operational) mode and control access (read-only/read &
control) are separate, composable gates. Read & control requires both
gates open; read-only is always safe.

## Per-action capability checks

Enforcement lives in the store (`controlDevice` in `src/store/mineStore.ts`),
not in the buttons, so every surface (DeepWater pump buttons, Energy
feeder register and source controls, Asset Inspector selects) is gated
identically:

- `pump.start` / `pump.stop` / `pump.toggle-standby` for pump duty changes
- `asset.restore` / `asset.fail` for feeder energise/trip
- `scenario.execute` to enable read & control, and for utility/generator/
  battery source commands

A role without the capability is refused before anything is applied or
dispatched, and the refusal is audited as a blocked control intent.
**Browser-side checks are a safety interlock, not a security boundary:**
in production the gateway/API must enforce the same checks server-side
with real IAM (see `docs/backend/BACKEND-AUDIT-AND-REMEDIATION.md`).

## POST /control — gateway contract

A commissioned site gateway exposes, next to the read endpoints
(`GET /health`, `/catalog`, `/samples/latest`), one write endpoint:

```
POST {gatewayUrl}/control
Content-Type: application/json

{
  "commandId": "cmd-…",          // unique per command; idempotency key
  "target": "pmp-201",           // device/asset id from the site config
  "action": "pump.start",        // see action table below
  "payload": { "pumpId": "pmp-201", "mode": "running" },
  "actor": "…", "role": "…",
  "atMs": 1734300000000,
  "mode": "operational",
  "access": "read-control"
}
```

**Acknowledgement contract.** MINE OS treats a command as accepted only
when the gateway returns HTTP 2xx **and** the JSON body does not contain
`"accepted": false`. Anything else — non-2xx, `accepted:false`, network
error, timeout — is a refusal, and the local simulation is **not**
changed. Gateways should return, e.g.:

```json
{ "accepted": true, "commandId": "cmd-…", "receivedAtMs": 1734300000123 }
```

Gateways must deduplicate on `commandId` (safe retries), enforce
per-action authorisation and site interlocks server-side, prove feedback
(run status, breaker position, SOC, …) through the read path before
acknowledging where the process requires it, and never acknowledge a
command it did not act on. MINE OS never writes to PLCs/OT devices
directly — the gateway owns the field protocol (Modbus/OPC UA/MQTT/…).

### Actions MINE OS can dispatch

| Target kind | Actions | Payload |
|---|---|---|
| Pump (per pump id) | `pump.start`, `pump.stop`, `pump.toggle-standby`, `pump.maintenance` | `{ pumpId, mode }` |
| Feeder (per feeder id) | `feeder.restore`, `feeder.fail`, `feeder.degraded`, `feeder.isolated`, `feeder.maintenance` | `{ feederId, status }` |
| Utility incomer | `utility.trip`, `utility.restore` | `{ engineering: { utilityAvailable } }` |
| Backup generator | `generator.connect`, `generator.disconnect`, `generator.available`, `generator.unavailable` | `{ engineering: { backupConnected?, switchingApproved?, generatorAvailable? } }` |
| Battery inverter | `battery.connect`, `battery.disconnect` | `{ engineering: { batteryConnected } }` |

Targets are plant-configuration ids (pump/feeder ids from the loaded mine
definition) or the logical source points above; the gateway maps them to
its tag list. Nothing site-specific is hard-coded in MINE OS.

## Honesty boundaries

- `scripts/simple-gateway.mjs` implements `/control` as a **template**: it
  records the command and acknowledges it, but drives no plant. Never
  present template acknowledgement as real actuation.
- Real control requires, per site: a commissioned gateway with mapped
  points, interlock and feedback proving, field calibration, and the
  Governance readiness checklist green — in addition to enabling
  read & control.
- The load-shed planner's "Apply shed" remains an explicit
  simulation-scenario action (labelled as such), and the Operations Desk
  remains a simulation preview. Use the per-device buttons for
  dispatch-first control.
- Every command, block, failure and simulation-only application is
  recorded in the control-intent audit list (Governance) with actor,
  role, mode, access posture and commandId.
