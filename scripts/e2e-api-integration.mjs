#!/usr/bin/env node
/**
 * End-to-end API integration check for the SPA↔backend seam.
 * Exercises the exact contract the Investigations module uses, against a
 * real running API + PostgreSQL:
 *   ready → idempotent create → replay → list → optimistic-lock transition
 *   → stale-version conflict → role enforcement → cross-site denial →
 *   audit trail → unauthenticated denial.
 *
 * Usage:
 *   E2E_API_URL=http://127.0.0.1:18787 \
 *   E2E_OPERATOR_KEY=... E2E_VIEWER_KEY=... E2E_ADMIN_KEY=... \
 *   node scripts/e2e-api-integration.mjs
 * Keys default to the local smoke values used in docs (operator/viewer
 * scoped to site-a). Exits non-zero on the first failed expectation.
 * Prints E2E_CREATED_ID=<id> so callers can verify persistence across a
 * server restart.
 */
const base = (process.env.E2E_API_URL || 'http://127.0.0.1:18787').replace(/\/$/, '');
const OP = process.env.E2E_OPERATOR_KEY || 'e2e-operator-secret';
const VIEWER = process.env.E2E_VIEWER_KEY || 'e2e-viewer-secret';
const ADMIN = process.env.E2E_ADMIN_KEY || 'e2e-admin-secret';
const SITE = 'site-a';

let failures = 0;
function check(label, condition, extra = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!condition) failures += 1;
}

async function call(method, path, { key, site = SITE, body, idem } = {}) {
  const headers = { accept: 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  if (site) headers['x-site-id'] = site;
  if (idem) headers['idempotency-key'] = idem;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, headers: res.headers, text };
}

const ready = await call('GET', '/ready', { site: null });
check('GET /ready 200 + store reachable', ready.status === 200 && ready.json?.checks?.storeReachable === true, JSON.stringify(ready.json?.checks));

const idemKey = `e2e-${Date.now().toString(36)}`;
const createBody = { title: `E2E investigation ${idemKey}`, trigger: { source: 'e2e-script', kind: 'manual-review' }, agentIds: ['power', 'safety'] };
const created = await call('POST', '/investigations', { key: OP, body: createBody, idem: idemKey });
check('POST /investigations 201', created.status === 201, `status=${created.status}`);
const id = created.json?.data?.id;
check('created record has id + version 1', Boolean(id) && created.json.data.version === 1);
console.log(`E2E_CREATED_ID=${id}`);

const replay = await call('POST', '/investigations', { key: OP, body: createBody, idem: idemKey });
check('idempotent replay returns same record', replay.status === 201 && replay.json?.data?.id === id && replay.headers.get('idempotency-replayed') === 'true');

const list = await call('GET', '/investigations?limit=50', { key: OP });
check('GET list contains the created record', list.status === 200 && (list.json?.data ?? []).some((r) => r.id === id));

const moved = await call('PATCH', `/investigations/${id}/status`, { key: OP, body: { status: 'planning', expectedVersion: 1 } });
check('transition with expectedVersion=1 → planning v2', moved.status === 200 && moved.json?.data?.version === 2 && moved.json?.data?.status === 'planning');

const stale = await call('PATCH', `/investigations/${id}/status`, { key: OP, body: { status: 'awaiting_approval', expectedVersion: 1 } });
check('stale transition → 409 VERSION_CONFLICT', stale.status === 409 && stale.json?.error?.code === 'VERSION_CONFLICT');

const viewerCreate = await call('POST', '/investigations', { key: VIEWER, body: createBody, idem: `${idemKey}-v` });
check('viewer cannot create (403 FORBIDDEN)', viewerCreate.status === 403 && viewerCreate.json?.error?.code === 'FORBIDDEN');

const crossSite = await call('GET', '/investigations', { key: OP, site: 'site-b' });
check('cross-site access denied (403 SITE_FORBIDDEN)', crossSite.status === 403 && crossSite.json?.error?.code === 'SITE_FORBIDDEN');

const audit = await call('GET', '/audit-log?limit=50', { key: ADMIN, site: null });
check('admin audit log contains investigation.create', audit.status === 200 && (audit.json?.data ?? []).some((e) => e.action === 'investigation.create'));

const sites = await call('GET', '/sites', { key: OP, site: null });
check('GET /sites returns only the operator sites (site-a)', sites.status === 200 && JSON.stringify((sites.json?.data ?? []).map((s) => s.id)) === JSON.stringify(['site-a']));

const sitesAdmin = await call('GET', '/sites', { key: ADMIN, site: null });
check('GET /sites for all-sites admin includes site-a', sitesAdmin.status === 200 && (sitesAdmin.json?.data ?? []).some((s) => s.id === 'site-a'));

const noAuth = await call('GET', '/investigations', {});
check('unauthenticated request → 401', noAuth.status === 401);

console.log(failures === 0 ? 'E2E RESULT: ALL CHECKS PASSED' : `E2E RESULT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
