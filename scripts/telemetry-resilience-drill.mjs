#!/usr/bin/env node
/**
 * Telemetry pipeline resilience drill.
 *
 *   DATABASE_URL=postgres://... node scripts/telemetry-resilience-drill.mjs
 *
 * Starts its own API instance (dist build) on port 18796 against the given
 * (disposable) database, then verifies:
 *   - delayed messages: old observedAt accepted, stored timestamp preserved
 *     (never relabelled as live), lastSeen reflects gateway contact freshness;
 *   - invalid timestamps: future samples rejected with TIMESTAMP_IN_FUTURE;
 *   - duplicate messages: re-delivery counted, not stored twice;
 *   - sensor reconnection: lastSeen advances after new accepted data;
 *   - high-volume ingestion: 4 x 500 samples, measured throughput;
 *   - worker/API crash: SIGKILL during a 500-sample batch, restart, and the
 *     batch is all-or-nothing (0 or 500 rows) - no partial corruption.
 * Requires apps/api/dist (npm run build --workspace=@mine-os/api).
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api');
const PORT = 18796;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'telemetry-drill-secret';
const SITE = 'site-drill';
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('DATABASE_URL is required (point it at a disposable database).');
  process.exit(2);
}

let failures = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!ok) failures += 1;
};

let api = null;
function startApi() {
  api = spawn(process.execPath, ['dist/index.js'], {
    cwd: API_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(PORT),
      MINEOS_API_KEYS_JSON: JSON.stringify([{ id: 'drill', key: KEY, role: 'operator', sites: [SITE] }]),
      RATE_LIMIT_STORE: 'memory',
    },
    stdio: 'ignore',
  });
}
async function waitReady(timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${BASE}/ready`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(300);
  }
  return false;
}
async function killApi() {
  if (!api) return;
  const exited = new Promise((resolve) => api.once('exit', resolve));
  api.kill('SIGKILL');
  await exited;
  api = null;
}
async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'x-site-id': SITE, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const samples = (deviceId, metric, count, startMs) =>
  Array.from({ length: count }, (_, i) => ({ deviceId, metric, value: i, observedAtMs: startMs + i }));

startApi();
if (!(await waitReady())) { await killApi(); console.error('API did not become ready'); process.exit(2); }
console.log(`API ready on ${BASE} (own process, disposable DB)`);

const device = await call('POST', '/devices', { name: 'Drill pump', kind: 'pump', externalKey: `drill-${Date.now()}` });
const deviceId = device.json.data.id;

// 1. Delayed message: two hours old, still accepted and stored with its true time.
const delayedMs = Date.now() - 2 * 3600_000;
const delayed = await call('POST', '/telemetry', { samples: [{ deviceId, metric: 'delayed_flow', value: 42, observedAtMs: delayedMs }] });
check('delayed sample accepted (not dropped)', delayed.json.data.accepted === 1);
const delayedRows = await call('GET', `/telemetry?deviceId=${deviceId}&limit=10`);
const delayedRow = delayedRows.json.data.find((r) => r.metric === 'delayed_flow');
check('delayed sample keeps its original timestamp (never relabelled live)', delayedRow?.observedAtMs === delayedMs, `age=${Math.round((Date.now() - delayedRow.observedAtMs) / 60000)} min`);
const devicesAfterDelayed = await call('GET', '/devices');
check('lastSeen reflects gateway contact, not sample time', devicesAfterDelayed.json.data[0].lastSeenAtMs > delayedMs);

// 2. Invalid timestamp: future data is refused.
const future = await call('POST', '/telemetry', { samples: [{ deviceId, metric: 'future', value: 1, observedAtMs: Date.now() + 3600_000 }] });
check('future timestamp rejected', future.status === 400 && future.json.error.code === 'TIMESTAMP_IN_FUTURE');

// 3. Duplicate messages.
const dupObserved = Date.now() - 1000;
await call('POST', '/telemetry', { samples: [{ deviceId, metric: 'dup', value: 1, observedAtMs: dupObserved }] });
const dup = await call('POST', '/telemetry', { samples: [{ deviceId, metric: 'dup', value: 1, observedAtMs: dupObserved }] });
check('duplicate re-delivery counted, not stored twice', dup.json.data.accepted === 0 && dup.json.data.duplicates === 1);

// 4. Sensor reconnection: lastSeen advances.
const seenBefore = devicesAfterDelayed.json.data[0].lastSeenAtMs;
await sleep(1100);
const reconnect = await call('POST', '/telemetry', { samples: [{ deviceId, metric: 'reconnect', value: 1, observedAtMs: Date.now() - 500 }] });
const seenAfter = (await call('GET', '/devices')).json.data[0].lastSeenAtMs;
check('reconnection advances lastSeen', reconnect.json.data.accepted === 1 && seenAfter > seenBefore);

// 5. High-volume ingestion.
const volumeStart = Date.now();
let acceptedVolume = 0;
const volumeBase = Date.now() - 60_000;
for (let batch = 0; batch < 4; batch++) {
  const res = await call('POST', '/telemetry', { samples: samples(deviceId, `vol_${batch}`, 500, volumeBase) });
  acceptedVolume += res.json.data.accepted;
}
const volumeMs = Date.now() - volumeStart;
check('high-volume ingestion: 2000 samples accepted', acceptedVolume === 2000, `${volumeMs}ms -> ${Math.round(2000 / (volumeMs / 1000))} samples/s`);

// 6. Crash during a batch: all-or-nothing.
const crashMetric = 'crash_batch';
const crashObserved = Date.now() - 2000;
const inflight = fetch(`${BASE}/telemetry`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'x-site-id': SITE, 'content-type': 'application/json' },
  body: JSON.stringify({ samples: samples(deviceId, crashMetric, 500, crashObserved) }),
}).catch(() => null);
await sleep(3);
await killApi();
await inflight;
startApi();
if (!(await waitReady())) { console.error('API did not restart'); process.exit(2); }
const crashPool = new pg.Pool({ connectionString: databaseUrl });
const crashCount = await crashPool.query(`SELECT count(*)::int AS n FROM telemetry_samples WHERE metric = $1`, [crashMetric]);
await crashPool.end();
const crashRows = crashCount.rows[0].n;
check('crash during batch leaves no partial write (all-or-nothing)', crashRows === 0 || crashRows === 500, `${crashRows} rows stored`);

await killApi();
console.log(failures === 0 ? 'TELEMETRY DRILL: ALL CHECKS PASSED' : `TELEMETRY DRILL: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
