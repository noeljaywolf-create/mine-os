import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from './app.js';
import { hashApiKey, type ApiKeyRecord } from './auth.js';

const KEYS: ApiKeyRecord[] = [
  { id: 'viewer-1', keyHash: hashApiKey('viewer-secret'), role: 'viewer', sites: ['site-a'] },
  { id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator', sites: ['site-a'] },
  { id: 'admin-1', keyHash: hashApiKey('admin-secret'), role: 'admin', sites: [] },
];

function harness(opts: { production?: boolean; rateLimitPerMin?: number } = {}) {
  return buildApp({ apiKeys: KEYS, production: opts.production ?? true, rateLimitPerMin: opts.rateLimitPerMin ?? 120 });
}

const auth = (secret: string, site = 'site-a') => ({
  authorization: `Bearer ${secret}`,
  'x-site-id': site,
});

const validBody = {
  title: 'North sump rising',
  trigger: { source: 'test', kind: 'level-high' },
  agentIds: ['power', 'deepwater'],
};

test('health is unauthenticated and ready reports auth configuration', async () => {
  const app = harness();
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  const ready = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.json().authConfigured, true);
  await app.close();
});

test('missing and wrong API keys are rejected with structured 401', async () => {
  const app = harness();
  const noKey = await app.inject({ method: 'GET', url: '/investigations', headers: { 'x-site-id': 'site-a' } });
  assert.equal(noKey.statusCode, 401);
  assert.equal(noKey.json().error.code, 'UNAUTHORIZED');
  assert.ok(noKey.headers['x-request-id']);
  const wrong = await app.inject({ method: 'GET', url: '/investigations', headers: auth('wrong-secret') });
  assert.equal(wrong.statusCode, 401);
  await app.close();
});

test('production mode with no keys fails closed (no dev fallback)', async () => {
  const app = buildApp({ apiKeys: [], production: true });
  const res = await app.inject({ method: 'GET', url: '/investigations', headers: { 'x-site-id': 'site-a' } });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test('dev fallback authenticates only outside production when no keys configured', async () => {
  const app = buildApp({ apiKeys: [], production: false });
  const res = await app.inject({ method: 'GET', url: '/investigations', headers: { 'x-site-id': 'site-a' } });
  assert.equal(res.statusCode, 200);
  await app.close();
});

test('viewer cannot create; operator can; site isolation enforced', async () => {
  const app = harness();
  const asViewer = await app.inject({ method: 'POST', url: '/investigations', headers: auth('viewer-secret'), payload: validBody });
  assert.equal(asViewer.statusCode, 403);
  assert.equal(asViewer.json().error.code, 'FORBIDDEN');

  const created = await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: validBody });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().data.status, 'created');
  assert.equal(created.json().data.version, 1);

  const wrongSite = await app.inject({ method: 'GET', url: '/investigations', headers: auth('operator-secret', 'site-b') });
  assert.equal(wrongSite.statusCode, 403);
  assert.equal(wrongSite.json().error.code, 'SITE_FORBIDDEN');
  await app.close();
});

test('invalid bodies fail validation with structured details, never 500', async () => {
  const app = harness();
  const res = await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: { trigger: {} } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'VALIDATION_FAILED');
  assert.ok(Array.isArray(res.json().error.details));
  const badList = await app.inject({ method: 'GET', url: '/investigations?limit=9999', headers: auth('viewer-secret') });
  assert.equal(badList.statusCode, 400);
  await app.close();
});

test('idempotency: replay returns same record, key reuse with different body conflicts', async () => {
  const app = harness();
  const headers = { ...auth('operator-secret'), 'idempotency-key': 'req-123' };
  const first = await app.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  assert.equal(first.statusCode, 201);
  const replay = await app.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  assert.equal(replay.statusCode, 201);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.equal(replay.json().data.id, first.json().data.id);
  const conflict = await app.inject({ method: 'POST', url: '/investigations', headers, payload: { ...validBody, title: 'Different title' } });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'IDEMPOTENCY_CONFLICT');
  await app.close();
});

test('status transitions enforce allowed edges and optimistic locking', async () => {
  const app = harness();
  const created = await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: validBody });
  const id = created.json().data.id;

  const invalid = await app.inject({ method: 'PATCH', url: `/investigations/${id}/status`, headers: auth('operator-secret'), payload: { status: 'completed' } });
  assert.equal(invalid.statusCode, 409);
  assert.equal(invalid.json().error.code, 'INVALID_TRANSITION');

  const ok = await app.inject({ method: 'PATCH', url: `/investigations/${id}/status`, headers: auth('operator-secret'), payload: { status: 'planning', expectedVersion: 1 } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().data.version, 2);

  const stale = await app.inject({ method: 'PATCH', url: `/investigations/${id}/status`, headers: auth('operator-secret'), payload: { status: 'awaiting_approval', expectedVersion: 1 } });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
  await app.close();
});

test('soft delete hides the record from reads and lists', async () => {
  const app = harness();
  const created = await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: validBody });
  const id = created.json().data.id;
  const del = await app.inject({ method: 'DELETE', url: `/investigations/${id}`, headers: auth('operator-secret') });
  assert.equal(del.statusCode, 200);
  const get = await app.inject({ method: 'GET', url: `/investigations/${id}`, headers: auth('viewer-secret') });
  assert.equal(get.statusCode, 404);
  const list = await app.inject({ method: 'GET', url: '/investigations', headers: auth('viewer-secret') });
  assert.equal(list.json().total, 0);
  await app.close();
});

test('rate limiting returns 429 with Retry-After', async () => {
  const app = harness({ rateLimitPerMin: 2 });
  for (let i = 0; i < 2; i++) {
    const res = await app.inject({ method: 'GET', url: '/investigations', headers: auth('viewer-secret') });
    assert.equal(res.statusCode, 200);
  }
  const limited = await app.inject({ method: 'GET', url: '/investigations', headers: auth('viewer-secret') });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  await app.close();
});

test('audit log is admin-only and records creates', async () => {
  const app = harness();
  await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: validBody });
  const asOperator = await app.inject({ method: 'GET', url: '/audit-log', headers: auth('operator-secret') });
  assert.equal(asOperator.statusCode, 403);
  const asAdmin = await app.inject({ method: 'GET', url: '/audit-log', headers: auth('admin-secret') });
  assert.equal(asAdmin.statusCode, 200);
  assert.ok(asAdmin.json().data.some((e: { action: string }) => e.action === 'investigation.create'));
  await app.close();
});

test('pagination bounds and totals are consistent', async () => {
  const app = harness();
  for (let i = 0; i < 3; i++) {
    await app.inject({ method: 'POST', url: '/investigations', headers: auth('operator-secret'), payload: { ...validBody, title: `Investigation ${i}` } });
  }
  const page = await app.inject({ method: 'GET', url: '/investigations?limit=2&offset=2', headers: auth('viewer-secret') });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().total, 3);
  assert.equal(page.json().data.length, 1);
  await app.close();
});
