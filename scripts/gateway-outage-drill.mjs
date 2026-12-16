#!/usr/bin/env node
/**
 * Gateway disconnection / reconnection drill against a running MINE OS API.
 *
 *   node scripts/gateway-outage-drill.mjs
 * env: E2E_API_URL (default http://127.0.0.1:18080/api), E2E_OPERATOR_KEY,
 *      E2E_SITE_ID (default site-a)
 *
 * Simulates a gateway that goes offline mid-stream and reconnects with a
 * buffered backlog:
 *   1. register an equipment device; push a batch (online)
 *   2. "disconnect": no traffic. Asserts lastSeenAt is NOT refreshed (no fake
 *      liveness) and old samples keep their original observedAt.
 *   3. "reconnect": flush the buffered duplicates -> counted as duplicates,
 *      no double rows; push new samples -> accepted, lastSeenAt advances.
 *   4. invalid device is rejected and never written under the site.
 * Exits non-zero on the first failed assertion.
 */
const base = (process.env.E2E_API_URL || 'http://127.0.0.1:18080/api').replace(/\/$/, '');
const key = process.env.E2E_OPERATOR_KEY || '3553706a34eb7e4213bc2e8af1277663b7e5ece7209627ea';
const site = process.env.E2E_SITE_ID || 'site-a';

let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures += 1;
};

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, 'x-site-id': site, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const device = await call('POST', '/devices', { name: 'Drill pump', kind: 'pump', externalKey: `drill-${Date.now()}` });
check('device registered', device.status === 201, `status=${device.status}`);
const deviceId = device.json.data.id;

const t0 = Date.now() - 5000;
const batch = [
  { deviceId, metric: 'flow_m3h', value: 110, unit: 'm3/h', observedAtMs: t0 },
  { deviceId, metric: 'power_kw', value: 55, unit: 'kW', observedAtMs: t0 },
];
const online = await call('POST', '/telemetry', { gatewayId: 'gw-drill', samples: batch });
check('online batch accepted', online.json.data.accepted === 2);

const seenBefore = (await call('GET', '/devices')).json.data.find((d) => d.id === deviceId).lastSeenAtMs;

// --- simulated disconnection: nothing is pushed for a while
await new Promise((r) => setTimeout(r, 3000));
const during = (await call('GET', '/devices')).json.data.find((d) => d.id === deviceId).lastSeenAtMs;
check('disconnected gateway does not refresh lastSeen (no fake liveness)', during === seenBefore, `lastSeen unchanged=${during === seenBefore}`);
const history = (await call('GET', `/telemetry?deviceId=${deviceId}&limit=10`)).json.data;
check('stored samples keep original observedAt (not relabelled live)', history.every((s) => s.observedAtMs === t0), `agesMs=${Date.now() - t0}`);

// --- reconnection: gateway flushes its buffered backlog (same readings)
const flush = await call('POST', '/telemetry', { gatewayId: 'gw-drill', samples: batch });
check('buffered backlog on reconnect is deduplicated', flush.json.data.accepted === 0 && flush.json.data.duplicates === 2);
const rowsAfterFlush = (await call('GET', `/telemetry?deviceId=${deviceId}&limit=10`)).json.data.length;
check('no duplicate rows in history', rowsAfterFlush === 2, `rows=${rowsAfterFlush}`);

const t1 = Date.now() - 1000;
const fresh = await call('POST', '/telemetry', { gatewayId: 'gw-drill', samples: [{ deviceId, metric: 'flow_m3h', value: 118, unit: 'm3/h', observedAtMs: t1 }] });
check('fresh sample after reconnect accepted', fresh.json.data.accepted === 1);
const seenAfter = (await call('GET', '/devices')).json.data.find((d) => d.id === deviceId).lastSeenAtMs;
check('lastSeen advances after reconnect', seenAfter > seenBefore);

const bad = await call('POST', '/telemetry', { samples: [{ deviceId: '00000000-0000-4000-8000-000000000000', metric: 'x', value: 1, observedAtMs: t1 }] });
check('unregistered device rejected (422)', bad.status === 422 && bad.json.data.rejected.length === 1);

console.log(failures === 0 ? 'GATEWAY DRILL: ALL CHECKS PASSED' : `GATEWAY DRILL: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
