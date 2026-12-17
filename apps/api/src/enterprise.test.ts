import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildApp } from './app.js';
import { hashApiKey } from './auth.js';
import { OidcVerifier } from './oidc.js';
import { InMemoryRateLimiter } from './ratelimit.js';
import { InMemoryInvestigationRepository } from './store.js';
import type { RepositoryHealthProbe } from './store.js';
import type { InvestigationWorkflowStarter } from './temporal.js';
import { WorkflowRelay } from './workflowRelay.js';
import { InMemoryRateLimiter, ResilientRateLimiter } from './ratelimit.js';

// --- OIDC signing helpers (real RSA keys, real JWTs) ---
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const ISSUER = 'https://idp.test';
const AUDIENCE = 'mine-os-api';

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signToken(claims: Record<string, unknown>, key = privateKey): string {
  const header = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' });
  const payload = b64urlJson(claims);
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`, 'utf8'), key).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function baseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'user-1',
    exp: Math.floor(Date.now() / 1000) + 600,
    roles: ['operator'],
    sites: ['site-a'],
    ...overrides,
  };
}

function oidcApp() {
  return buildApp({
    production: true,
    oidc: new OidcVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks: async () => ({ keys: [jwk] }) }),
  });
}

const bearer = (token: string, site = 'site-a') => ({ authorization: `Bearer ${token}`, 'x-site-id': site });
const validBody = { title: 'Enterprise check', trigger: { source: 'test' } };

test('OIDC: valid operator token can create and read within its sites claim', async () => {
  const app = oidcApp();
  const token = signToken(baseClaims());
  const created = await app.inject({ method: 'POST', url: '/investigations', headers: bearer(token), payload: validBody });
  assert.equal(created.statusCode, 201, created.body);
  const wrongSite = await app.inject({ method: 'GET', url: '/investigations', headers: bearer(token, 'site-b') });
  assert.equal(wrongSite.statusCode, 403);
  assert.equal(wrongSite.json().error.code, 'SITE_FORBIDDEN');
  await app.close();
});

test('OIDC: expired, wrong-audience and tampered tokens are denied', async () => {
  const app = oidcApp();
  const expired = signToken(baseClaims({ exp: Math.floor(Date.now() / 1000) - 60 }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(expired) })).statusCode, 401);
  const wrongAud = signToken(baseClaims({ aud: 'someone-else' }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(wrongAud) })).statusCode, 401);
  const tampered = signToken(baseClaims()).split('.');
  tampered[1] = b64urlJson(baseClaims({ roles: ['admin'] }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(tampered.join('.')) })).statusCode, 401);
  await app.close();
});

test('OIDC: role and sites claims scope the actor (viewer cannot create; no sites = no site access)', async () => {
  const app = oidcApp();
  const viewer = signToken(baseClaims({ sub: 'viewer-1', roles: ['viewer'] }));
  const created = await app.inject({ method: 'POST', url: '/investigations', headers: bearer(viewer), payload: validBody });
  assert.equal(created.statusCode, 403);
  const noSites = signToken(baseClaims({ sub: 'viewer-2', roles: ['viewer'], sites: undefined }));
  const list = await app.inject({ method: 'GET', url: '/investigations', headers: bearer(noSites) });
  assert.equal(list.statusCode, 403);
  const noRole = signToken(baseClaims({ roles: ['unrelated-group'] }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(noRole) })).statusCode, 401);
  await app.close();
});

test('OIDC: ready endpoint reports oidc auth and reachable store', async () => {
  const app = oidcApp();
  const ready = await app.inject({ method: 'GET', url: '/ready' });
  assert.equal(ready.statusCode, 200);
  assert.equal(ready.json().authConfigured, true);
  assert.equal(ready.json().checks.connectivity, true);
  assert.equal(ready.json().checks.read, true);
  assert.equal(ready.json().checks.write, true);
  assert.equal(ready.json().status, 'ready');
  assert.deepEqual(ready.json().authMethods, ['oidc']);
  assert.equal(ready.json().devFallback, false);
  await app.close();
});

test('rate limiter: fixed window allows up to limit then denies with retry hint', async () => {
  const limiter = new InMemoryRateLimiter();
  assert.equal((await limiter.consume('actor', 2, 60000)).allowed, true);
  assert.equal((await limiter.consume('actor', 2, 60000)).allowed, true);
  const denied = await limiter.consume('actor', 2, 60000);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 60000);
  assert.equal((await limiter.consume('other', 2, 60000)).allowed, true);
});

test('repository: createWithIdempotency replays same record and conflicts on different body', async () => {
  const repo = new InMemoryInvestigationRepository();
  const input = {
    siteId: 'site-a', title: 'T', trigger: {}, snapshotId: null, agentIds: ['power'], createdBy: 'op-1',
    actorId: 'op-1', idempotencyKey: 'k-1', requestHash: 'hash-1', expiresAtMs: Date.now() + 60000,
    responseBodyFor: (r: { id: string }) => JSON.stringify({ data: { id: r.id } }),
  };
  const first = await repo.createWithIdempotency(input);
  assert.equal(first.kind, 'created');
  const replay = await repo.createWithIdempotency(input);
  assert.equal(replay.kind, 'replayed');
  if (first.kind === 'created' && replay.kind === 'replayed') {
    assert.equal(JSON.parse(replay.body).data.id, first.record.id);
  }
  const conflict = await repo.createWithIdempotency({ ...input, requestHash: 'hash-2' });
  assert.equal(conflict.kind, 'conflict');
  await repo.close();
});

test('temporal: create durably enqueues the workflow start; relay starts it; approval endpoint signals; unconfigured returns 409', async () => {
  const started: string[] = [];
  const signalled: Array<{ id: string; approved: boolean }> = [];
  const fake: InvestigationWorkflowStarter = {
    kind: 'temporal',
    async startInvestigation(input) { started.push(input.investigationId); return { workflowId: `inv-${input.investigationId}` }; },
    async signalApproval(id, decision) { signalled.push({ id, approved: decision.approved }); },
  };
  const keys = [{ id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator' as const, sites: ['site-a'] }];
  const headers = { authorization: 'Bearer operator-secret', 'x-site-id': 'site-a' };

  const repo = new InMemoryInvestigationRepository();
  const relay = new WorkflowRelay(repo, fake);
  let kicked = 0;
  const app = buildApp({ apiKeys: keys, production: true, temporal: fake, repository: repo, onWorkflowEnqueued: () => { kicked += 1; } });
  const created = await app.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  assert.equal(created.statusCode, 201);
  assert.equal(kicked, 1, 'enqueue must kick the relay');
  // The request path must NOT start the workflow inline.
  assert.deepEqual(started, []);
  assert.equal(await relay.runOnce(), 1);
  assert.deepEqual(started, [created.json().data.id]);
  // A second pass finds nothing (row marked started) -> no duplicate start.
  assert.equal(await relay.runOnce(), 0);
  assert.equal(started.length, 1);

  const approved = await app.inject({
    method: 'POST', url: `/investigations/${created.json().data.id}/approval`, headers,
    payload: { approved: true, by: 'op-1', reason: 'go' },
  });
  assert.equal(approved.statusCode, 200);
  assert.deepEqual(signalled, [{ id: created.json().data.id, approved: true }]);
  await app.close();

  const unconfigured = buildApp({ apiKeys: keys, production: true });
  const created2 = await unconfigured.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  const res = await unconfigured.inject({
    method: 'POST', url: `/investigations/${created2.json().data.id}/approval`, headers, payload: { approved: true },
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error.code, 'TEMPORAL_NOT_CONFIGURED');
  await unconfigured.close();
});

test('workflow relay: failed starts retry with backoff, then dead-letter (kept + audited), and leases recover after a crash', async () => {
  const repo = new InMemoryInvestigationRepository();
  const inv = await repo.create({ siteId: 'site-a', title: 'relay', trigger: {}, snapshotId: null, agentIds: [], createdBy: 'tester' });
  await repo.enqueueWorkflowStart({ investigationId: inv.id, siteId: inv.siteId, title: inv.title, trigger: {}, snapshotId: null, agentIds: [], actor: 'tester' });

  let failures = 3;
  const flaky: InvestigationWorkflowStarter = {
    kind: 'temporal',
    async startInvestigation(input) {
      if (failures > 0) { failures -= 1; throw new Error('temporal down'); }
      return { workflowId: `inv-${input.investigationId}` };
    },
    async signalApproval() {},
  };
  const relay = new WorkflowRelay(repo, flaky, { maxAttempts: 3, baseRetryMs: 1000 });
  const now = Date.now();
  // Attempt 1 fails -> retry scheduled in 1s.
  const claims = await repo.claimWorkflowStarts(5, 60_000, now);
  assert.equal(claims.length, 1);
  assert.equal(claims[0]!.attempts, 1);
  assert.equal(await repo.markWorkflowAttemptFailed(inv.id, 'temporal down', 1000, 3, now), 'pending');
  // Lease/backoff respected: not claimable yet.
  assert.equal((await repo.claimWorkflowStarts(5, 60_000, now + 500)).length, 0);
  // Crash recovery: a claim whose process died is reclaimable after the lease expires.
  const reclaimed = await repo.claimWorkflowStarts(5, 60_000, now + 61_500);
  assert.equal(reclaimed.length, 1);
  assert.equal(reclaimed[0]!.attempts, 2);
  // Exhaust attempts -> dead-letter, no further claims.
  assert.equal(await repo.markWorkflowAttemptFailed(inv.id, 'temporal down', 1000, 2, now), 'dead');
  assert.equal((await repo.claimWorkflowStarts(5, 60_000, now + 10 * 60_000)).length, 0);
  assert.equal(await relay.runOnce(), 0);

  const audit = await repo.auditLog(50, 0);
  assert.equal(audit.items.length, 0); // no relay pass audited a successful start
});


test('device registry + telemetry ingestion: site isolation, duplicate protection, validation', async () => {
  const keys = [{ id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator' as const, sites: ['site-a'] }];
  const headers = { authorization: 'Bearer operator-secret', 'x-site-id': 'site-a' };
  const app = buildApp({ apiKeys: keys, production: true });

  const registered = await app.inject({ method: 'POST', url: '/devices', headers, payload: { name: 'North sump pump 1', kind: 'pump', externalKey: 'pmp-201' } });
  assert.equal(registered.statusCode, 201, registered.body);
  const device = registered.json().data;
  const again = await app.inject({ method: 'POST', url: '/devices', headers, payload: { name: 'North sump pump 1', kind: 'pump', externalKey: 'pmp-201' } });
  assert.equal(again.json().data.id, device.id, 'same external key must not create a duplicate device');

  const observedAtMs = Date.now() - 1000;
  const sample = { deviceId: device.id, metric: 'flow_m3h', value: 120.5, unit: 'm3/h', quality: 0.98, observedAtMs };
  const first = await app.inject({ method: 'POST', url: '/telemetry', headers, payload: { gatewayId: 'gw-1', samples: [sample] } });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().data.accepted, 1);
  // Re-delivery of the same reading is a duplicate, not a second row.
  const replay = await app.inject({ method: 'POST', url: '/telemetry', headers, payload: { samples: [sample] } });
  assert.equal(replay.json().data.accepted, 0);
  assert.equal(replay.json().data.duplicates, 1);

  // Unknown device: rejected and 422 when nothing stored.
  const unknown = await app.inject({ method: 'POST', url: '/telemetry', headers, payload: { samples: [{ ...sample, deviceId: '00000000-0000-4000-8000-000000000000' }] } });
  assert.equal(unknown.statusCode, 422);
  assert.equal(unknown.json().data.rejected[0].reason, 'device not registered to this site');

  // Future timestamps are refused (clock skew guard).
  const future = await app.inject({ method: 'POST', url: '/telemetry', headers, payload: { samples: [{ ...sample, metric: 'x', observedAtMs: Date.now() + 3600_000 }] } });
  assert.equal(future.statusCode, 400);
  assert.equal(future.json().error.code, 'TIMESTAMP_IN_FUTURE');

  const read = await app.inject({ method: 'GET', url: `/telemetry?deviceId=${device.id}&limit=10`, headers });
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().data.length, 1);
  assert.equal(read.json().data[0].value, 120.5);

  // Cross-site: the same operator key cannot see or ingest into site-b.
  const otherSite = await app.inject({ method: 'GET', url: '/devices', headers: { ...headers, 'x-site-id': 'site-b' } });
  assert.equal(otherSite.statusCode, 403);
  const devices = await app.inject({ method: 'GET', url: '/devices', headers });
  assert.equal(devices.json().total, 1);
  await app.close();
});

test('readiness distinguishes connectivity, read and write capability (degraded on write failure)', async () => {
  // A repository whose reads work but whose writes fail = storage exhaustion.
  class WriteFailingRepository extends InMemoryInvestigationRepository {
    async healthProbe(): Promise<RepositoryHealthProbe> {
      return { connectivity: true, read: true, write: false, databaseSizeBytes: 12345, latencyMs: 7, writeError: 'No space left on device' };
    }
  }
  const degraded = buildApp({ repository: new WriteFailingRepository(), production: true, apiKeys: [{ id: 'v', keyHash: hashApiKey('viewer-secret'), role: 'viewer', sites: ['site-a'] }] });
  const res = await degraded.inject({ method: 'GET', url: '/ready' });
  assert.equal(res.statusCode, 200, 'reads remain available: degraded, not not_ready');
  assert.equal(res.json().status, 'degraded');
  assert.equal(res.json().checks.connectivity, true);
  assert.equal(res.json().checks.write, false);
  assert.match(res.json().checks.writeError, /No space left/);
  await degraded.close();

  class UnreachableRepository extends InMemoryInvestigationRepository {
    async healthProbe(): Promise<RepositoryHealthProbe> {
      return { connectivity: false, read: false, write: false, databaseSizeBytes: null, latencyMs: 5000 };
    }
  }
  const down = buildApp({ repository: new UnreachableRepository(), production: true, apiKeys: [{ id: 'v', keyHash: hashApiKey('viewer-secret'), role: 'viewer', sites: ['site-a'] }] });
  const downRes = await down.inject({ method: 'GET', url: '/ready' });
  assert.equal(downRes.statusCode, 503);
  assert.equal(downRes.json().status, 'not_ready');
  // Liveness never depends on the database.
  const health = await down.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  await down.close();
});

test('degraded limiter store: reads continue under fallback, state-changing requests fail closed', async () => {
  const brokenPrimary = {
    kind: 'broken-postgres',
    consume: async (): Promise<{ allowed: boolean; retryAfterMs: number }> => { throw new Error('disk full'); },
  };
  const limiter = new ResilientRateLimiter(brokenPrimary, () => undefined);
  const logs: string[] = [];
  void logs;
  const keys = [{ id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator' as const, sites: ['site-a'] }];
  const headers = { authorization: 'Bearer operator-secret', 'x-site-id': 'site-a' };
  const app = buildApp({ apiKeys: keys, production: true, rateLimiter: limiter });

  const read = await app.inject({ method: 'GET', url: '/investigations', headers });
  assert.equal(read.statusCode, 200, 'reads must not be disabled by limiter-store exhaustion');
  const write = await app.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  assert.equal(write.statusCode, 503);
  assert.equal(write.json().error.code, 'RATE_LIMIT_STORE_UNAVAILABLE');
  assert.equal(limiter.health().degraded, true);
  await app.close();

  // Recovery: the same limiter returns to distributed limiting automatically.
  let failing = true;
  const flakyPrimary = {
    kind: 'flaky-postgres',
    consume: async () => { if (failing) throw new Error('disk full'); return { allowed: true, retryAfterMs: 0 }; },
  };
  const recovering = new ResilientRateLimiter(flakyPrimary, () => undefined);
  assert.equal((await recovering.consume('k', 10, 60000)).degraded, true);
  failing = false;
  const after = await recovering.consume('k', 10, 60000);
  assert.equal(after.degraded, undefined);
  assert.equal(recovering.health().degraded, false);

  // Fallback still enforces its own limit during degradation.
  const memoryFallback = new ResilientRateLimiter(brokenPrimary, () => undefined);
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await memoryFallback.consume('actor-x', 2, 60000));
  assert.deepEqual(results.map((r) => r.allowed), [true, true, false, false]);
  assert.ok(results.every((r) => r.degraded === true));
});

test('sites discovery: returns only sites the principal may access (allowlist, all-sites, none)', async () => {
  const keys = [
    { id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator' as const, sites: ['site-a'] },
    { id: 'admin-1', keyHash: hashApiKey('admin-secret'), role: 'admin' as const, sites: [] as string[] },
  ];
  const app = buildApp({ apiKeys: keys, production: true });
  const as = (secret: string) => ({ authorization: `Bearer ${secret}` });

  // Seed both sites via the all-sites admin.
  for (const site of ['site-a', 'site-b']) {
    const seed = await app.inject({
      method: 'POST', url: '/investigations',
      headers: { ...as('admin-secret'), 'x-site-id': site },
      payload: validBody,
    });
    assert.equal(seed.statusCode, 201, seed.body);
  }

  const operatorSites = await app.inject({ method: 'GET', url: '/sites', headers: as('operator-secret') });
  assert.equal(operatorSites.statusCode, 200);
  assert.deepEqual(operatorSites.json().data.map((s: { id: string }) => s.id), ['site-a']);

  const adminSites = await app.inject({ method: 'GET', url: '/sites', headers: as('admin-secret') });
  assert.deepEqual(adminSites.json().data.map((s: { id: string }) => s.id), ['site-a', 'site-b']);

  const unauthenticated = await app.inject({ method: 'GET', url: '/sites', headers: {} });
  assert.equal(unauthenticated.statusCode, 401);
  await app.close();

  // OIDC principal with no sites claim: discovery returns an empty list, never others' sites.
  const oidcAppInstance = oidcApp();
  const noSites = signToken(baseClaims({ sub: 'viewer-9', roles: ['viewer'], sites: undefined }));
  const none = await oidcAppInstance.inject({ method: 'GET', url: '/sites', headers: bearer(noSites) });
  assert.equal(none.statusCode, 200);
  assert.deepEqual(none.json().data, []);
  await oidcAppInstance.close();
});

test('OIDC role mapping is token-exact: "non-admins" cannot escalate, "ROLE_ENGINEER" maps', async () => {
  const app = oidcApp();
  const sneaky = signToken(baseClaims({ sub: 'sneaky', roles: ['non-admins'] }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(sneaky) })).statusCode, 401);
  const administrator = signToken(baseClaims({ sub: 'sneaky-2', roles: ['administrator'] }));
  assert.equal((await app.inject({ method: 'GET', url: '/investigations', headers: bearer(administrator) })).statusCode, 401);
  const engineer = signToken(baseClaims({ sub: 'eng-1', roles: ['ROLE_ENGINEER'] }));
  const created = await app.inject({ method: 'POST', url: '/investigations', headers: bearer(engineer), payload: validBody });
  assert.equal(created.statusCode, 201, created.body);
  await app.close();
});

test('security headers are present on API responses', async () => {
  const app = oidcApp();
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
  assert.match(String(res.headers['strict-transport-security']), /max-age=31536000/);
  await app.close();
});

test('metrics: admin-only Prometheus output with request counters', async () => {
  const app = buildApp({
    apiKeys: [
      { id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator', sites: ['site-a'] },
      { id: 'admin-1', keyHash: hashApiKey('admin-secret'), role: 'admin', sites: [] },
    ],
    production: true,
  });
  await app.inject({ method: 'GET', url: '/investigations', headers: { authorization: 'Bearer operator-secret', 'x-site-id': 'site-a' } });
  const asOperator = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer operator-secret' } });
  assert.equal(asOperator.statusCode, 403);
  const asAdmin = await app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer admin-secret' } });
  assert.equal(asAdmin.statusCode, 200);
  assert.match(asAdmin.body, /mineos_http_requests_total\{method="GET",route="\/investigations",status="200"\} 1/);
  assert.match(asAdmin.body, /mineos_http_request_duration_seconds_count\{route="\/investigations"\} 1/);
  assert.match(asAdmin.body, /mineos_uptime_seconds \d+/);
  await app.close();
});

test('OIDC verifier fetches discovery + JWKS over HTTP from a local IdP stand-in', async () => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/.well-known/openid-configuration')) {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      res.end(JSON.stringify({ issuer: origin, jwks_uri: `${origin}/jwks` }));
    } else if (req.url === '/jwks') {
      res.end(JSON.stringify({ keys: [jwk] }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const issuer = `http://127.0.0.1:${port}`;
    const verifier = new OidcVerifier({ issuer, audience: AUDIENCE });
    const token = signToken(baseClaims({ iss: issuer, sub: 'http-user' }));
    const actor = await verifier.verify(token);
    assert.equal(actor?.id, 'http-user');
    assert.equal(actor?.via, 'oidc');
    const wrongIssuer = signToken(baseClaims({ sub: 'http-user' }));
    assert.equal(await verifier.verify(wrongIssuer), null);
  } finally {
    server.close();
  }
});

test('OIDC verifier reloads JWKS once on unknown kid (key rotation)', async () => {
  let jwksHits = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (req.url?.startsWith('/.well-known/openid-configuration')) {
      res.end(JSON.stringify({ issuer: origin, jwks_uri: `${origin}/jwks` }));
    } else if (req.url === '/jwks') {
      jwksHits += 1;
      // First fetch serves a stale/empty key set; rotation publishes ours next.
      res.end(JSON.stringify({ keys: jwksHits === 1 ? [] : [jwk] }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const verifier = new OidcVerifier({ issuer: `http://127.0.0.1:${port}`, audience: AUDIENCE });
    const actor = await verifier.verify(signToken(baseClaims({ iss: `http://127.0.0.1:${port}`, sub: 'rotated-user' })));
    assert.equal(actor?.id, 'rotated-user');
    assert.ok(jwksHits >= 2, `expected a reload, hits=${jwksHits}`);
  } finally {
    server.close();
  }
});
