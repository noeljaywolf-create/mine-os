# Industrial Integration Architecture

_What exists in the repository today versus what a commissioned site must provide.
Telemetry ingestion is implemented server-side (verified against real PostgreSQL);
gateway protocol bridging and physical device feedback are commissioning work._

## 1. Data path

```
Sensors/PLCs ──(Modbus TCP / OPC UA / MQTT / vendor)──► Industrial gateway
        (site-commissioned; owns field protocol, interlocks, safety logic)
                              │  HTTPS JSON contract
                              ▼
        MINE OS API ──► device registry (site-scoped) ──► telemetry_samples (validated, deduplicated)
                              │
                              └──► /control (read & control mode only) ──► gateway ──► equipment
```

MINE OS never speaks Modbus/OPC UA to equipment directly, and never bypasses
PLC safety logic. The gateway is the single OT boundary.

## 2. Gateway contract (implemented on both sides for the template)

Read (required):
- `GET /health` → `{status:'ok', ...}`
- `GET /catalog` → `{sensors:[{sensorId, sourceTag, assetId, kind, unit}]}`
- `GET /samples/latest` → `{samples:[{sensorId|sourceTag, epochMs, value, unit, quality(0..1)}]}`

Write (only for read & control, commissioned sites):
- `POST /control` with `{commandId, target, action, payload, actor, role, atMs, mode, access}` → 2xx + `{accepted:true,...}`; any non-2xx or `accepted:false` is a refusal. See `docs/operations/CONTROL-MODES.md`.

Template implementation: `scripts/simple-gateway.mjs` (records and
acknowledges commands; drives no plant).

## 3. Supported equipment classes

The device registry supports: pump, generator, feeder, inverter, valve, sensor,
meter, gateway, other. Each device is registered per site with an optional
`externalKey` (gateway tag prefix or equipment asset id) so samples map to the
correct equipment record.

## 4. Telemetry ingestion (implemented + verified)

`POST /telemetry` (operator role, `X-Site-Id`):
```json
{ "gatewayId": "gw-1", "samples": [ { "deviceId": "<uuid>", "metric": "flow_m3h",
  "value": 120.5, "unit": "m3/h", "quality": 0.98, "observedAtMs": 1734300000000 } ] }
```

Guarantees:
- **Site isolation**: a device not registered to the caller's site is rejected (`422` when nothing stored) and never written under another tenant.
- **Duplicate protection**: unique `(device_id, metric, observed_at)`; re-delivery counts as `duplicates`.
- **Validation**: finite values, quality 0..1, bounded batch (≤500), future timestamps (>5 min skew) refused.
- **Freshness**: `devices.last_seen_at` updates on accepted data; "online" is a freshness question, never a stored flag.
- **History**: `GET /telemetry?deviceId&sinceMs&limit` (viewer, site-scoped).
- **Retention**: `npm run db:retention --workspace=@mine-os/api` (`TELEMETRY_RETENTION_DAYS`, default 365) prunes telemetry plus expired idempotency/rate rows; audit and investigations are never pruned.

Verified against real PostgreSQL: register (idempotent by external key),
accept, duplicate, cross-site rejection, query, retention sweep, last-seen.

## 5. Communication health and failure behaviour

- Gateway poll failures in the SPA adapter retry with exponential backoff (5s→60s) and surface `lastError`/failure counts; data is never marked live on failure.
- Missing/stale telemetry: samples carry `observedAt`; consumers must compare with now (the SPA shows freshness and lowers confidence). No silent gaps are filled.
- Ingestion rejects unknown devices rather than guessing a mapping.

## 6. Equipment feedback: the honest command-state model

Distinct states, never collapsed:
1. **Command issued** (operator pressed, local intent recorded)
2. **Gateway acknowledged** (`accepted:true` from `/control`)
3. **Device feedback** (gateway reports actual device state via read tags)
4. **Verified physical state** (field-verified, e.g. breaker position/flow)

Today MINE OS implements 1–2 and mirrors the simulated state only on (2).
States 3–4 require gateway feedback tags and commissioning; MINE OS does not
claim them. Control is fail-closed and requires Operational mode + read &
control access + per-action capability.

## 7. Site commissioning requirements

- Gateway with protocol drivers for each equipment class, tag map, and unit scaling.
- Interlock and safety logic in PLC/gateway (not in MINE OS).
- Feedback tags for every controllable device before control mode is enabled.
- Network allowlisting, certificates, and an approved change window.
- Field calibration of sensors against reference instruments.
