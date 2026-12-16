import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { buildApp } from './app.js';
import { hashApiKey } from './auth.js';
import { OidcVerifier } from './oidc.js';
import { InMemoryRateLimiter } from './ratelimit.js';
import { InMemoryInvestigationRepository } from './store.js';
import type { InvestigationWorkflowStarter } from './temporal.js';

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
  assert.deepEqual(ready.json().authMethods, ['oidc']);
  assert.equal(ready.json().checks.storeReachable, true);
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

test('temporal: create starts workflow best-effort; approval endpoint signals; unconfigured returns 409', async () => {
  const started: string[] = [];
  const signalled: Array<{ id: string; approved: boolean }> = [];
  const fake: InvestigationWorkflowStarter = {
    kind: 'temporal',
    async startInvestigation(input) { started.push(input.investigationId); return { workflowId: `inv-${input.investigationId}` }; },
    async signalApproval(id, decision) { signalled.push({ id, approved: decision.approved }); },
  };
  const keys = [{ id: 'op-1', keyHash: hashApiKey('operator-secret'), role: 'operator' as const, sites: ['site-a'] }];
  const headers = { authorization: 'Bearer operator-secret', 'x-site-id': 'site-a' };

  const app = buildApp({ apiKeys: keys, production: true, temporal: fake });
  const created = await app.inject({ method: 'POST', url: '/investigations', headers, payload: validBody });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(started, [created.json().data.id]);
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
