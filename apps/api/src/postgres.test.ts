import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { PostgresRateLimiter } from './ratelimit.js';
import { PostgresInvestigationRepository } from './store.postgres.js';

/**
 * Postgres integration test. Runs only when MINEOS_TEST_DATABASE_URL points
 * at a disposable test database, e.g.:
 *   MINEOS_TEST_DATABASE_URL=postgres://mineos:pw@localhost:5433/mineos_test npm test
 * The schema is applied, tables truncated, then the real repository and
 * rate limiter are exercised (transactions, optimistic locking, atomic
 * idempotency, cross-connection rate limit). Skipped otherwise — never
 * silently "passed".
 */
const url = process.env['MINEOS_TEST_DATABASE_URL'];

test('postgres repository + rate limiter end-to-end (requires MINEOS_TEST_DATABASE_URL)', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url });
  const here = dirname(fileURLToPath(import.meta.url));
  const schema = readFileSync(resolve(here, '../db/schema.sql'), 'utf8');
  try {
    await pool.query(schema);
    await pool.query('TRUNCATE investigations, audit_log, idempotency_keys, rate_windows, sites CASCADE');

    const repo = new PostgresInvestigationRepository(pool);
    assert.equal(await repo.ping(), true);

    const created = await repo.create({
      siteId: 'site-pg', title: 'PG check', trigger: { a: 1 }, snapshotId: null, agentIds: ['power'], createdBy: 'tester',
    });
    assert.equal(created.status, 'created');
    assert.equal(created.version, 1);
    assert.equal((await repo.get(created.id))?.title, 'PG check');
    assert.equal((await repo.list('site-pg', undefined, 10, 0)).total, 1);

    // Optimistic locking + transition legality.
    assert.equal(await repo.transition(created.id, 'completed', 1), 'invalid');
    const moved = await repo.transition(created.id, 'planning', 1);
    assert.equal(typeof moved, 'object');
    assert.equal(await repo.transition(created.id, 'awaiting_approval', 1), 'conflict');

    // Atomic idempotency: replay returns the same record; different hash conflicts.
    const idem = {
      siteId: 'site-pg', title: 'Idem', trigger: {}, snapshotId: null, agentIds: ['power'] as string[], createdBy: 'tester',
      actorId: 'tester', idempotencyKey: 'pg-k1', requestHash: 'h1', expiresAtMs: Date.now() + 60000,
      responseBodyFor: (r: { id: string }) => JSON.stringify({ id: r.id }),
    };
    const first = await repo.createWithIdempotency(idem);
    const replay = await repo.createWithIdempotency(idem);
    assert.equal(first.kind, 'created');
    assert.equal(replay.kind, 'replayed');
    assert.equal(await repo.createWithIdempotency({ ...idem, requestHash: 'h2' }).then((r) => r.kind), 'conflict');

    // Audit round-trip.
    await repo.audit({ actorId: 'tester', role: 'operator', siteId: 'site-pg', action: 'test.act', outcome: 'done', requestId: 'req-1' });
    const log = await repo.auditLog(10, 0);
    assert.ok(log.items.some((e) => e.action === 'test.act'));

    // Soft delete hides the record.
    await repo.softDelete(created.id);
    assert.equal(await repo.get(created.id), null);

    // Shared-store rate limiting.
    const limiter = new PostgresRateLimiter(pool);
    assert.equal((await limiter.consume('pg-actor', 2, 60000)).allowed, true);
    assert.equal((await limiter.consume('pg-actor', 2, 60000)).allowed, true);
    assert.equal((await limiter.consume('pg-actor', 2, 60000)).allowed, false);

    // pool.end() in finally closes the repository's pool too (same handle).
  } finally {
    await pool.end();
  }
  assert.ok(url, 'unreachable');
});
