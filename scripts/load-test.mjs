#!/usr/bin/env node
/**
 * Dependency-free load test for the MINE OS API.
 *
 *   node scripts/load-test.mjs [--url http://127.0.0.1:18787] [--key K]
 *     [--site site-a] [--concurrency 20] [--duration 10]
 *
 * Mixed workload per worker: 75% list (GET /investigations), 15% create
 * (POST with a unique Idempotency-Key), 10% detail read of a created record.
 * Reports throughput, error rate and p50/p95/p99 latency. This measures THIS
 * machine and deployment only; it is a baseline, not a capacity claim.
 */
const args = process.argv.slice(2);
function arg(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 ? args[idx + 1] : fallback;
}
const base = (arg('url', process.env.E2E_API_URL || 'http://127.0.0.1:18787')).replace(/\/$/, '');
const key = arg('key', process.env.E2E_OPERATOR_KEY || 'e2e-operator-secret');
const site = arg('site', 'site-a');
const concurrency = Number(arg('concurrency', '20'));
const durationSec = Number(arg('duration', '10'));

const latencies = [];
const statuses = new Map();
const createdIds = [];
const stopAt = Date.now() + durationSec * 1000;

async function call(method, path, { body, idem } = {}) {
  const headers = { authorization: `Bearer ${key}`, 'x-site-id': site, accept: 'application/json' };
  if (body) headers['content-type'] = 'application/json';
  if (idem) headers['idempotency-key'] = idem;
  const started = performance.now();
  try {
    const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    latencies.push(performance.now() - started);
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    return { status: res.status, json };
  } catch {
    latencies.push(performance.now() - started);
    statuses.set('network-error', (statuses.get('network-error') ?? 0) + 1);
    return { status: 0, json: null };
  }
}

async function worker(id) {
  let n = 0;
  while (Date.now() < stopAt) {
    n += 1;
    const roll = Math.random();
    if (roll < 0.75) {
      await call('GET', '/investigations?limit=20');
    } else if (roll < 0.9) {
      const res = await call('POST', '/investigations', {
        body: { title: `Load ${id}-${n}`, trigger: { source: 'load-test' } },
        idem: `load-${id}-${n}`,
      });
      if (res.status === 201 && res.json?.data?.id) createdIds.push(res.json.data.id);
    } else if (createdIds.length > 0) {
      await call('GET', `/investigations/${createdIds[Math.floor(Math.random() * createdIds.length)]}`);
    } else {
      await call('GET', '/investigations?limit=5');
    }
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

console.log(`Load test: ${base} · concurrency=${concurrency} · duration=${durationSec}s`);
const ready = await fetch(`${base}/ready`).catch(() => null);
console.log(`Preflight /ready: ${ready ? ready.status : 'unreachable'}`);
const startedAt = Date.now();
await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
const wallSec = (Date.now() - startedAt) / 1000;
const sorted = [...latencies].sort((a, b) => a - b);
const errors = [...statuses.entries()].filter(([s]) => typeof s !== 'number' || s >= 400).reduce((sum, [, c]) => sum + c, 0);
console.log(`Requests: ${latencies.length} in ${wallSec.toFixed(1)}s → ${(latencies.length / wallSec).toFixed(0)} req/s`);
console.log(`Statuses: ${[...statuses.entries()].map(([s, c]) => `${s}×${c}`).join(' ')}`);
console.log(`Error rate: ${((errors / Math.max(1, latencies.length)) * 100).toFixed(2)}%`);
console.log(`Latency ms: p50=${percentile(sorted, 50).toFixed(1)} p95=${percentile(sorted, 95).toFixed(1)} p99=${percentile(sorted, 99).toFixed(1)} max=${(sorted[sorted.length - 1] ?? 0).toFixed(1)}`);
