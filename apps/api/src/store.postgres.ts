import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  STATUS_TRANSITIONS,
  type AuditEntry,
  type SiteSummary,
  type CreateInvestigationInput,
  type CreateWithIdempotencyResult,
  type IdempotencyRecord,
  type Investigation,
  type InvestigationRepository,
  type DeviceKind,
  type DeviceRecord,
  type IngestTelemetryResult,
  type InvestigationStatus,
  type RepositoryHealthProbe,
  type TelemetrySample,
  type TelemetrySampleInput,
  type WorkflowOutboxClaim,
  type WorkflowStartPayload,
} from './store.js';

/**
 * Production Postgres implementation of InvestigationRepository.
 * Transaction boundaries:
 * - createWithIdempotency: one transaction, advisory-xact-locked on
 *   (actorId, idempotencyKey); investigation + idempotency row commit together.
 * - transition/softDelete: guarded UPDATEs (version / deleted_at predicates)
 *   so concurrent writers cannot clobber each other (optimistic locking).
 * Apply db/schema.sql first (npm run db:migrate). Sites are auto-provisioned
 * on first use (INSERT ... ON CONFLICT DO NOTHING) to satisfy the FK.
 */

interface InvestigationRow {
  id: string;
  site_id: string;
  title: string;
  status: InvestigationStatus;
  trigger: Record<string, unknown>;
  snapshot_id: string | null;
  agent_ids: string[] | null;
  created_by: string;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

const COLUMNS = 'id, site_id, title, status, trigger, snapshot_id, agent_ids, created_by, version, created_at, updated_at, deleted_at';

function toInvestigation(row: InvestigationRow): Investigation {
  return {
    id: row.id,
    siteId: row.site_id,
    title: row.title,
    status: row.status,
    trigger: (row.trigger ?? {}) as Record<string, unknown>,
    snapshotId: row.snapshot_id,
    agentIds: row.agent_ids ? [...row.agent_ids] : [],
    createdBy: row.created_by,
    version: Number(row.version),
    createdAtMs: new Date(row.created_at).getTime(),
    updatedAtMs: new Date(row.updated_at).getTime(),
    deletedAtMs: row.deleted_at == null ? null : new Date(row.deleted_at).getTime(),
  };
}

async function ensureSite(client: PoolClient, siteId: string): Promise<void> {
  await client.query('INSERT INTO sites (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [siteId]);
}

export class PostgresInvestigationRepository implements InvestigationRepository {
  readonly kind = 'postgres' as const;
  constructor(private readonly pool: Pool) {}

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Deep readiness probe. Connectivity = SELECT 1; read = a real table read;
   * write = a TEMP table round-trip (temp relations live in the data
   * filesystem, so a full disk fails it). Storage size is informational; the
   * capacity itself belongs to the host and is alerted via node_exporter.
   */
  async healthProbe(): Promise<RepositoryHealthProbe> {
    const started = Date.now();
    const probe: RepositoryHealthProbe = { connectivity: false, read: false, write: false, databaseSizeBytes: null, latencyMs: 0 };
    try {
      await this.pool.query('SELECT 1');
      probe.connectivity = true;
    } catch { /* connectivity stays false */ }
    if (probe.connectivity) {
      try {
        await this.pool.query('SELECT 1 FROM sites LIMIT 1');
        probe.read = true;
      } catch { /* read failed (e.g. missing schema) */ }
      try {
        const size = await this.pool.query<{ size: string }>('SELECT pg_database_size(current_database())::text AS size');
        probe.databaseSizeBytes = Number(size.rows[0]?.size ?? 0) || null;
      } catch { /* size is informational only */ }
      try {
        await this.pool.query('CREATE TEMP TABLE _mineos_rw_probe (x int); INSERT INTO _mineos_rw_probe VALUES (1); DROP TABLE _mineos_rw_probe;');
        probe.write = true;
      } catch (err) {
        probe.writeError = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
      }
    }
    probe.latencyMs = Date.now() - started;
    return probe;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async listSites(accessibleSiteIds: string[] | null): Promise<SiteSummary[]> {
    if (accessibleSiteIds !== null && accessibleSiteIds.length === 0) return [];
    const res = accessibleSiteIds === null
      ? await this.pool.query<{ id: string; name: string }>('SELECT id, name FROM sites ORDER BY id')
      : await this.pool.query<{ id: string; name: string }>('SELECT id, name FROM sites WHERE id = ANY($1) ORDER BY id', [accessibleSiteIds]);
    const byId = new Map(res.rows.map((r) => [r.id, { id: r.id, name: r.name }]));
    // Allowed-but-unprovisioned sites still surface (name = id).
    for (const id of accessibleSiteIds ?? []) {
      if (!byId.has(id)) byId.set(id, { id, name: id });
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async registerDevice(input: { siteId: string; name: string; kind: DeviceKind; externalKey?: string | null }): Promise<DeviceRecord> {
    const client = await this.pool.connect();
    try {
      await ensureSite(client, input.siteId);
      const res = await client.query<{ id: string; site_id: string; name: string; kind: DeviceKind; external_key: string | null; created_at: Date; last_seen_at: Date | null }>(
        `INSERT INTO devices (site_id, name, kind, external_key) VALUES ($1, $2, $3, $4)
         ON CONFLICT (site_id, external_key) DO UPDATE SET name = devices.name
         RETURNING id, site_id, name, kind, external_key, created_at, last_seen_at`,
        [input.siteId, input.name, input.kind, input.externalKey ?? null],
      );
      const r = res.rows[0]!;
      return { id: r.id, siteId: r.site_id, name: r.name, kind: r.kind, externalKey: r.external_key, createdAtMs: new Date(r.created_at).getTime(), lastSeenAtMs: r.last_seen_at ? new Date(r.last_seen_at).getTime() : null };
    } finally {
      client.release();
    }
  }

  async listDevices(siteId: string): Promise<DeviceRecord[]> {
    const res = await this.pool.query<{ id: string; site_id: string; name: string; kind: DeviceKind; external_key: string | null; created_at: Date; last_seen_at: Date | null }>(
      'SELECT id, site_id, name, kind, external_key, created_at, last_seen_at FROM devices WHERE site_id = $1 ORDER BY name',
      [siteId],
    );
    return res.rows.map((r) => ({ id: r.id, siteId: r.site_id, name: r.name, kind: r.kind, externalKey: r.external_key, createdAtMs: new Date(r.created_at).getTime(), lastSeenAtMs: r.last_seen_at ? new Date(r.last_seen_at).getTime() : null }));
  }

  async ingestTelemetry(siteId: string, samples: TelemetrySampleInput[]): Promise<IngestTelemetryResult> {
    const result: IngestTelemetryResult = { accepted: 0, duplicates: 0, rejected: [] };
    if (samples.length === 0) return result;
    const client = await this.pool.connect();
    try {
      const ids = [...new Set(samples.map((s) => s.deviceId))];
      const known = await client.query<{ id: string }>('SELECT id FROM devices WHERE site_id = $1 AND id = ANY($2)', [siteId, ids]);
      const knownIds = new Set(known.rows.map((r) => r.id));
      const valid = samples.filter((s) => {
        if (knownIds.has(s.deviceId)) return true;
        result.rejected.push({ deviceId: s.deviceId, reason: 'device not registered to this site' });
        return false;
      });
      if (valid.length === 0) return result;
      await client.query('BEGIN');
      for (const s of valid) {
        const inserted = await client.query(
          `INSERT INTO telemetry_samples (site_id, device_id, metric, value, unit, quality, observed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (device_id, metric, observed_at) DO NOTHING`,
          [siteId, s.deviceId, s.metric, s.value, s.unit ?? null, s.quality ?? null, new Date(s.observedAtMs)],
        );
        if (inserted.rowCount === 1) result.accepted += 1;
        else result.duplicates += 1;
      }
      await client.query(
        'UPDATE devices SET last_seen_at = now() WHERE site_id = $1 AND id = ANY($2)',
        [siteId, [...new Set(valid.map((s) => s.deviceId))]],
      );
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async queryTelemetry(siteId: string, filter: { deviceId?: string; sinceMs?: number; limit: number }): Promise<TelemetrySample[]> {
    const params: unknown[] = [siteId];
    let where = 'site_id = $1';
    if (filter.deviceId) { params.push(filter.deviceId); where += ` AND device_id = $${params.length}`; }
    if (filter.sinceMs) { params.push(new Date(filter.sinceMs)); where += ` AND observed_at >= $${params.length}`; }
    params.push(filter.limit);
    const res = await this.pool.query<{ site_id: string; device_id: string; metric: string; value: number; unit: string | null; quality: number | null; observed_at: Date; received_at: Date }>(
      `SELECT site_id, device_id, metric, value, unit, quality, observed_at, received_at FROM telemetry_samples
       WHERE ${where} ORDER BY observed_at DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((r) => ({
      siteId: r.site_id, deviceId: r.device_id, metric: r.metric, value: Number(r.value),
      ...(r.unit != null ? { unit: r.unit } : {}), ...(r.quality != null ? { quality: Number(r.quality) } : {}),
      observedAtMs: new Date(r.observed_at).getTime(), receivedAtMs: new Date(r.received_at).getTime(),
    }));
  }

  async sweepTelemetry(retentionDays: number): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM telemetry_samples WHERE observed_at < now() - ($1::int * interval '1 day')`,
      [retentionDays],
    );
    return res.rowCount ?? 0;
  }

  async enqueueWorkflowStart(payload: WorkflowStartPayload): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_outbox (investigation_id, site_id, payload) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (investigation_id) DO NOTHING`,
      [payload.investigationId, payload.siteId, JSON.stringify(payload)],
    );
  }

  async claimWorkflowStarts(limit: number, leaseMs: number, nowMs: number): Promise<WorkflowOutboxClaim[]> {
    const res = await this.pool.query<{ investigation_id: string; site_id: string; payload: WorkflowStartPayload; attempts: number }>(
      `UPDATE workflow_outbox SET attempts = attempts + 1, lease_until = $2::timestamptz, updated_at = now()
       WHERE investigation_id IN (
         SELECT investigation_id FROM workflow_outbox
         WHERE status = 'pending' AND next_attempt_at <= $3::timestamptz
           AND (lease_until IS NULL OR lease_until <= $3::timestamptz)
         ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       RETURNING investigation_id, site_id, payload, attempts`,
      [limit, new Date(nowMs + leaseMs), new Date(nowMs)],
    );
    return res.rows.map((r) => ({ investigationId: r.investigation_id, siteId: r.site_id, payload: r.payload, attempts: Number(r.attempts) }));
  }

  async markWorkflowStarted(investigationId: string, workflowId: string): Promise<void> {
    await this.pool.query(
      `UPDATE workflow_outbox SET status = 'started', workflow_id = $2, lease_until = NULL, updated_at = now() WHERE investigation_id = $1`,
      [investigationId, workflowId],
    );
  }

  async markWorkflowAttemptFailed(investigationId: string, error: string, retryDelayMs: number, maxAttempts: number, nowMs: number): Promise<'pending' | 'dead'> {
    const res = await this.pool.query<{ status: string; attempts: number }>(
      `UPDATE workflow_outbox
       SET status = CASE WHEN attempts >= $4 THEN 'dead' ELSE 'pending' END,
           last_error = $2, lease_until = NULL,
           next_attempt_at = $3::timestamptz, updated_at = now()
       WHERE investigation_id = $1 RETURNING status, attempts`,
      [investigationId, error.slice(0, 1000), new Date(nowMs + retryDelayMs), maxAttempts],
    );
    return res.rows[0]?.status === 'dead' ? 'dead' : 'pending';
  }

  async create(input: CreateInvestigationInput): Promise<Investigation> {
    const client = await this.pool.connect();
    try {
      await ensureSite(client, input.siteId);
      const res = await client.query<InvestigationRow>(
        `INSERT INTO investigations (id, site_id, title, status, trigger, snapshot_id, agent_ids, created_by)
         VALUES ($1, $2, $3, 'created', $4::jsonb, $5, $6, $7) RETURNING ${COLUMNS}`,
        [randomUUID(), input.siteId, input.title, JSON.stringify(input.trigger), input.snapshotId, input.agentIds, input.createdBy],
      );
      return toInvestigation(res.rows[0]!);
    } finally {
      client.release();
    }
  }

  async createWithIdempotency(input: CreateInvestigationInput & {
    actorId: string; idempotencyKey: string; requestHash: string; expiresAtMs: number;
    responseBodyFor: (record: Investigation) => string;
  }): Promise<CreateWithIdempotencyResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${input.actorId}:${input.idempotencyKey}`]);
      const existing = await client.query<{ request_hash: string; status: number; response_body: string; expires_at: Date | string }>(
        'SELECT request_hash, status, response_body, expires_at FROM idempotency_keys WHERE actor_id = $1 AND idem_key = $2 FOR UPDATE',
        [input.actorId, input.idempotencyKey],
      );
      const row = existing.rows[0];
      if (row && new Date(row.expires_at).getTime() > Date.now()) {
        await client.query('COMMIT');
        if (row.request_hash !== input.requestHash) return { kind: 'conflict' };
        return { kind: 'replayed', status: Number(row.status), body: row.response_body };
      }
      if (row) {
        await client.query('DELETE FROM idempotency_keys WHERE actor_id = $1 AND idem_key = $2', [input.actorId, input.idempotencyKey]);
      }
      await ensureSite(client, input.siteId);
      const inserted = await client.query<InvestigationRow>(
        `INSERT INTO investigations (id, site_id, title, status, trigger, snapshot_id, agent_ids, created_by)
         VALUES ($1, $2, $3, 'created', $4::jsonb, $5, $6, $7) RETURNING ${COLUMNS}`,
        [randomUUID(), input.siteId, input.title, JSON.stringify(input.trigger), input.snapshotId, input.agentIds, input.createdBy],
      );
      const record = toInvestigation(inserted.rows[0]!);
      const body = input.responseBodyFor(record);
      await client.query(
        'INSERT INTO idempotency_keys (actor_id, idem_key, request_hash, status, response_body, expires_at) VALUES ($1, $2, $3, 201, $4, $5)',
        [input.actorId, input.idempotencyKey, input.requestHash, body, new Date(input.expiresAtMs)],
      );
      await client.query('COMMIT');
      return { kind: 'created', record, body };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async get(id: string): Promise<Investigation | null> {
    const res = await this.pool.query<InvestigationRow>(
      `SELECT ${COLUMNS} FROM investigations WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    const row = res.rows[0];
    return row ? toInvestigation(row) : null;
  }

  async list(siteId: string, status: InvestigationStatus | undefined, limit: number, offset: number): Promise<{ items: Investigation[]; total: number }> {
    const params: unknown[] = [siteId];
    let statusClause = '';
    if (status) {
      params.push(status);
      statusClause = ` AND status = $${params.length}`;
    }
    const countRes = await this.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM investigations WHERE site_id = $1 AND deleted_at IS NULL${statusClause}`,
      params,
    );
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    params.push(limit, offset);
    const res = await this.pool.query<InvestigationRow>(
      `SELECT ${COLUMNS} FROM investigations WHERE site_id = $1 AND deleted_at IS NULL${statusClause}
       ORDER BY created_at DESC, id DESC LIMIT $${limitParam} OFFSET $${offsetParam}`,
      params,
    );
    return { items: res.rows.map(toInvestigation), total: Number(countRes.rows[0]!.count) };
  }

  async transition(id: string, to: InvestigationStatus, expectedVersion: number | undefined): Promise<Investigation | 'conflict' | 'invalid' | null> {
    const current = await this.pool.query<InvestigationRow>(
      `SELECT ${COLUMNS} FROM investigations WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    const row = current.rows[0];
    if (!row) return null;
    if (expectedVersion != null && expectedVersion !== Number(row.version)) return 'conflict';
    if (!STATUS_TRANSITIONS[row.status].includes(to)) return 'invalid';
    const updated = await this.pool.query<InvestigationRow>(
      `UPDATE investigations SET status = $2, version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $3 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
      [id, to, Number(row.version)],
    );
    // Zero rows updated means a concurrent writer won the race.
    return updated.rows[0] ? toInvestigation(updated.rows[0]) : 'conflict';
  }

  async softDelete(id: string): Promise<Investigation | null> {
    const res = await this.pool.query<InvestigationRow>(
      `UPDATE investigations SET deleted_at = now(), version = version + 1, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`,
      [id],
    );
    const row = res.rows[0];
    return row ? toInvestigation(row) : null;
  }

  async audit(entry: Omit<AuditEntry, 'id' | 'atMs'> & { atMs?: number }): Promise<void> {
    await this.pool.query(
      'INSERT INTO audit_log (id, at, actor_id, role, site_id, action, outcome, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [randomUUID(), entry.atMs != null ? new Date(entry.atMs) : new Date(), entry.actorId, entry.role, entry.siteId, entry.action, entry.outcome, entry.requestId],
    );
  }

  async auditLog(limit: number, offset: number): Promise<{ items: AuditEntry[]; total: number }> {
    const countRes = await this.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM audit_log');
    const res = await this.pool.query<{ id: string; at: Date | string; actor_id: string; role: string; site_id: string | null; action: string; outcome: string; request_id: string }>(
      'SELECT id, at, actor_id, role, site_id, action, outcome, request_id FROM audit_log ORDER BY seq DESC LIMIT $1 OFFSET $2',
      [limit, offset],
    );
    return {
      items: res.rows.map((r) => ({
        id: r.id,
        atMs: new Date(r.at).getTime(),
        actorId: r.actor_id,
        role: r.role,
        siteId: r.site_id,
        action: r.action,
        outcome: r.outcome,
        requestId: r.request_id,
      })),
      total: Number(countRes.rows[0]!.count),
    };
  }

  async getIdempotency(actorId: string, key: string): Promise<IdempotencyRecord | null> {
    const res = await this.pool.query<{ request_hash: string; status: number; response_body: string; expires_at: Date | string }>(
      'SELECT request_hash, status, response_body, expires_at FROM idempotency_keys WHERE actor_id = $1 AND idem_key = $2',
      [actorId, key],
    );
    const row = res.rows[0];
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.pool.query('DELETE FROM idempotency_keys WHERE actor_id = $1 AND idem_key = $2', [actorId, key]);
      return null;
    }
    return { key: `${actorId}:${key}`, actorId, requestHash: row.request_hash, status: Number(row.status), body: row.response_body, expiresAtMs: new Date(row.expires_at).getTime() };
  }

  async putIdempotency(record: IdempotencyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_keys (actor_id, idem_key, request_hash, status, response_body, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (actor_id, idem_key) DO UPDATE SET
         request_hash = EXCLUDED.request_hash, status = EXCLUDED.status,
         response_body = EXCLUDED.response_body, expires_at = EXCLUDED.expires_at`,
      [record.actorId, record.key, record.requestHash, record.status, record.body, new Date(record.expiresAtMs)],
    );
  }
}
