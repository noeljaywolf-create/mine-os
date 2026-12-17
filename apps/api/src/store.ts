import { randomUUID } from 'node:crypto';

/**
 * Persistence seam. Routes depend only on this interface.
 * - InMemoryInvestigationRepository: development/tests only (non-durable).
 * - PostgresInvestigationRepository (store.postgres.ts): production; the
 *   same contract backed by real transactions (see db/schema.sql).
 * Every method is async so both implementations share one honest shape.
 */

export type InvestigationStatus =
  | 'created'
  | 'planning'
  | 'awaiting_approval'
  | 'completed'
  | 'rejected'
  | 'cancelled';

export const STATUS_TRANSITIONS: Record<InvestigationStatus, InvestigationStatus[]> = {
  created: ['planning', 'cancelled'],
  planning: ['awaiting_approval', 'rejected', 'cancelled'],
  awaiting_approval: ['completed', 'rejected', 'cancelled'],
  completed: [],
  rejected: [],
  cancelled: [],
};

export interface Investigation {
  id: string;
  siteId: string;
  title: string;
  status: InvestigationStatus;
  trigger: Record<string, unknown>;
  snapshotId: string | null;
  agentIds: string[];
  createdBy: string;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
  deletedAtMs: number | null;
}

export interface AuditEntry {
  id: string;
  atMs: number;
  actorId: string;
  role: string;
  siteId: string | null;
  action: string;
  outcome: string;
  requestId: string;
}

export interface IdempotencyRecord {
  key: string;
  actorId: string;
  requestHash: string;
  status: number;
  body: string;
  expiresAtMs: number;
}

export interface CreateInvestigationInput {
  siteId: string;
  title: string;
  trigger: Record<string, unknown>;
  snapshotId: string | null;
  agentIds: string[];
  createdBy: string;
}

export type CreateWithIdempotencyResult =
  | { kind: 'created'; record: Investigation; body: string }
  | { kind: 'replayed'; status: number; body: string }
  | { kind: 'conflict' };

export interface SiteSummary {
  id: string;
  name: string;
}

export type DeviceKind = 'pump' | 'generator' | 'feeder' | 'inverter' | 'valve' | 'sensor' | 'meter' | 'gateway' | 'other';

export interface DeviceRecord {
  id: string;
  siteId: string;
  name: string;
  kind: DeviceKind;
  externalKey: string | null;
  createdAtMs: number;
  lastSeenAtMs: number | null;
}

export interface TelemetrySampleInput {
  deviceId: string;
  metric: string;
  value: number;
  unit?: string;
  quality?: number;
  observedAtMs: number;
}

export interface TelemetrySample extends TelemetrySampleInput {
  siteId: string;
  receivedAtMs: number;
}

export interface IngestTelemetryResult {
  accepted: number;
  duplicates: number;
  rejected: Array<{ deviceId: string; reason: string }>;
}

/** Deep health probe: separates connectivity from read/write capability and reports storage. */
export interface RepositoryHealthProbe {
  connectivity: boolean;
  read: boolean;
  write: boolean;
  /** Bytes used by the current database, when the backend can report it. */
  databaseSizeBytes: number | null;
  latencyMs: number;
  /** Sanitised error class for the write probe (never contains credentials). */
  writeError?: string;
}

export interface WorkflowStartPayload {
  investigationId: string;
  siteId: string;
  title: string;
  trigger: Record<string, unknown>;
  snapshotId: string | null;
  agentIds: string[];
  actor: string;
}

export interface WorkflowOutboxClaim {
  investigationId: string;
  siteId: string;
  payload: WorkflowStartPayload;
  /** Attempt number of this claim (1-based, incremented at claim time). */
  attempts: number;
}

export interface InvestigationRepository {
  readonly kind: 'memory' | 'postgres';
  ping(): Promise<boolean>;
  /** Deep probe used by /ready: connectivity, read, write, storage size. Must never throw. */
  healthProbe(): Promise<RepositoryHealthProbe>;
  /**
   * Sites visible to a principal. `accessibleSiteIds === null` means the
   * principal may access all sites; otherwise ONLY those ids are returned
   * (never rows outside the allowlist — no cross-tenant leakage). Ids the
   * principal may access but that have no investigations/sites row yet are
   * included with name = id so selectors work before first provisioning.
   */
  listSites(accessibleSiteIds: string[] | null): Promise<SiteSummary[]>;
  /** Register (or return, when externalKey already exists for the site) a device mapped to equipment. */
  registerDevice(input: { siteId: string; name: string; kind: DeviceKind; externalKey?: string | null }): Promise<DeviceRecord>;
  listDevices(siteId: string): Promise<DeviceRecord[]>;
  /**
   * Validate-and-store telemetry. Samples whose deviceId is not registered to
   * this site are rejected (never stored under another tenant). Duplicates
   * (same device/metric/observedAt) are counted, not stored twice. Updates
   * last_seen_at for devices with at least one accepted sample.
   */
  ingestTelemetry(siteId: string, samples: TelemetrySampleInput[]): Promise<IngestTelemetryResult>;
  queryTelemetry(siteId: string, filter: { deviceId?: string; sinceMs?: number; limit: number }): Promise<TelemetrySample[]>;
  /** Delete telemetry older than retentionDays; returns deleted row count. */
  sweepTelemetry(retentionDays: number): Promise<number>;
  /** Idempotent outbox enqueue for a workflow start (durable recovery record). */
  enqueueWorkflowStart(payload: WorkflowStartPayload): Promise<void>;
  /** Lease-style claim of due pending rows. Claimed rows are invisible to other claimants until the lease expires. */
  claimWorkflowStarts(limit: number, leaseMs: number, nowMs: number): Promise<WorkflowOutboxClaim[]>;
  markWorkflowStarted(investigationId: string, workflowId: string): Promise<void>;
  /** Record a failed attempt; returns 'dead' when attempts are exhausted. */
  markWorkflowAttemptFailed(investigationId: string, error: string, retryDelayMs: number, maxAttempts: number, nowMs: number): Promise<'pending' | 'dead'>;
  create(input: CreateInvestigationInput): Promise<Investigation>;
  /**
   * Atomic create-or-replay keyed by (actorId, idempotencyKey).
   * The Postgres implementation serialises on an advisory lock inside one
   * transaction, so concurrent duplicates across API instances can neither
   * double-create nor lose the stored response. `responseBodyFor` builds the
   * exact stored response body from the created record.
   */
  createWithIdempotency(input: CreateInvestigationInput & {
    actorId: string;
    idempotencyKey: string;
    requestHash: string;
    expiresAtMs: number;
    responseBodyFor: (record: Investigation) => string;
  }): Promise<CreateWithIdempotencyResult>;
  get(id: string): Promise<Investigation | null>;
  list(siteId: string, status: InvestigationStatus | undefined, limit: number, offset: number): Promise<{ items: Investigation[]; total: number }>;
  /** Optimistic-locking transition. Returns null when missing/deleted, 'conflict' on version mismatch, 'invalid' on illegal transition. */
  transition(id: string, to: InvestigationStatus, expectedVersion: number | undefined): Promise<Investigation | 'conflict' | 'invalid' | null>;
  softDelete(id: string): Promise<Investigation | null>;
  audit(entry: Omit<AuditEntry, 'id' | 'atMs'> & { atMs?: number }): Promise<void>;
  auditLog(limit: number, offset: number): Promise<{ items: AuditEntry[]; total: number }>;
  getIdempotency(actorId: string, key: string): Promise<IdempotencyRecord | null>;
  putIdempotency(record: IdempotencyRecord): Promise<void>;
  close(): Promise<void>;
}

export class InMemoryInvestigationRepository implements InvestigationRepository {
  readonly kind = 'memory' as const;
  private investigations = new Map<string, Investigation>();
  private auditEntries: AuditEntry[] = [];
  private idempotency = new Map<string, IdempotencyRecord>();
  private outbox = new Map<string, { payload: WorkflowStartPayload; status: 'pending' | 'started' | 'dead'; attempts: number; leaseUntilMs: number | null; nextAttemptAtMs: number; createdAtMs: number }>();
  private devices = new Map<string, DeviceRecord>();
  private telemetry: TelemetrySample[] = [];

  async ping(): Promise<boolean> { return true; }
  async close(): Promise<void> { /* nothing to release */ }

  async healthProbe(): Promise<RepositoryHealthProbe> {
    return { connectivity: true, read: true, write: true, databaseSizeBytes: null, latencyMs: 0 };
  }

  async listSites(accessibleSiteIds: string[] | null): Promise<SiteSummary[]> {
    const known = new Map<string, SiteSummary>();
    for (const record of this.investigations.values()) {
      if (!known.has(record.siteId)) known.set(record.siteId, { id: record.siteId, name: record.siteId });
    }
    if (accessibleSiteIds === null) {
      return [...known.values()].sort((a, b) => a.id.localeCompare(b.id));
    }
    return accessibleSiteIds
      .map((id) => known.get(id) ?? { id, name: id })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async registerDevice(input: { siteId: string; name: string; kind: DeviceKind; externalKey?: string | null }): Promise<DeviceRecord> {
    const existing = [...this.devices.values()].find((d) => d.siteId === input.siteId && input.externalKey != null && d.externalKey === input.externalKey);
    if (existing) return { ...existing };
    const record: DeviceRecord = {
      id: randomUUID(), siteId: input.siteId, name: input.name, kind: input.kind,
      externalKey: input.externalKey ?? null, createdAtMs: Date.now(), lastSeenAtMs: null,
    };
    this.devices.set(record.id, record);
    return { ...record };
  }

  async listDevices(siteId: string): Promise<DeviceRecord[]> {
    return [...this.devices.values()].filter((d) => d.siteId === siteId).map((d) => ({ ...d }));
  }

  async ingestTelemetry(siteId: string, samples: TelemetrySampleInput[]): Promise<IngestTelemetryResult> {
    const result: IngestTelemetryResult = { accepted: 0, duplicates: 0, rejected: [] };
    const seen = new Set(this.telemetry.map((t) => `${t.deviceId}|${t.metric}|${t.observedAtMs}`));
    const touched = new Set<string>();
    for (const sample of samples) {
      const device = this.devices.get(sample.deviceId);
      if (!device || device.siteId !== siteId) {
        result.rejected.push({ deviceId: sample.deviceId, reason: 'device not registered to this site' });
        continue;
      }
      const key = `${sample.deviceId}|${sample.metric}|${sample.observedAtMs}`;
      if (seen.has(key)) { result.duplicates += 1; continue; }
      seen.add(key);
      this.telemetry.push({ ...sample, siteId, receivedAtMs: Date.now() });
      touched.add(device.id);
      result.accepted += 1;
    }
    for (const id of touched) {
      const device = this.devices.get(id);
      if (device) device.lastSeenAtMs = Date.now();
    }
    return result;
  }

  async queryTelemetry(siteId: string, filter: { deviceId?: string; sinceMs?: number; limit: number }): Promise<TelemetrySample[]> {
    return this.telemetry
      .filter((t) => t.siteId === siteId
        && (filter.deviceId == null || t.deviceId === filter.deviceId)
        && (filter.sinceMs == null || t.observedAtMs >= filter.sinceMs))
      .sort((a, b) => b.observedAtMs - a.observedAtMs)
      .slice(0, filter.limit)
      .map((t) => ({ ...t }));
  }

  async sweepTelemetry(retentionDays: number): Promise<number> {
    const cutoff = Date.now() - retentionDays * 24 * 3600 * 1000;
    const before = this.telemetry.length;
    this.telemetry = this.telemetry.filter((t) => t.observedAtMs >= cutoff);
    return before - this.telemetry.length;
  }

  async enqueueWorkflowStart(payload: WorkflowStartPayload): Promise<void> {
    if (!this.outbox.has(payload.investigationId)) {
      this.outbox.set(payload.investigationId, { payload, status: 'pending', attempts: 0, leaseUntilMs: null, nextAttemptAtMs: 0, createdAtMs: Date.now() });
    }
  }

  async claimWorkflowStarts(limit: number, leaseMs: number, nowMs: number): Promise<WorkflowOutboxClaim[]> {
    const due = [...this.outbox.entries()]
      .filter(([, e]) => e.status === 'pending' && e.nextAttemptAtMs <= nowMs && (e.leaseUntilMs == null || e.leaseUntilMs <= nowMs))
      .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs)
      .slice(0, limit);
    return due.map(([investigationId, entry]) => {
      entry.attempts += 1;
      entry.leaseUntilMs = nowMs + leaseMs;
      return { investigationId, siteId: entry.payload.siteId, payload: entry.payload, attempts: entry.attempts };
    });
  }

  async markWorkflowStarted(investigationId: string): Promise<void> {
    const entry = this.outbox.get(investigationId);
    if (entry) { entry.status = 'started'; entry.leaseUntilMs = null; }
  }

  async markWorkflowAttemptFailed(investigationId: string, _error: string, retryDelayMs: number, maxAttempts: number, nowMs: number): Promise<'pending' | 'dead'> {
    const entry = this.outbox.get(investigationId);
    if (!entry) return 'dead';
    entry.leaseUntilMs = null;
    if (entry.attempts >= maxAttempts) {
      entry.status = 'dead';
      return 'dead';
    }
    entry.nextAttemptAtMs = nowMs + retryDelayMs;
    return 'pending';
  }

  async create(input: CreateInvestigationInput): Promise<Investigation> {
    const now = Date.now();
    const record: Investigation = {
      id: randomUUID(),
      siteId: input.siteId,
      title: input.title,
      status: 'created',
      trigger: input.trigger,
      snapshotId: input.snapshotId,
      agentIds: [...input.agentIds],
      createdBy: input.createdBy,
      version: 1,
      createdAtMs: now,
      updatedAtMs: now,
      deletedAtMs: null,
    };
    this.investigations.set(record.id, record);
    return { ...record, trigger: { ...record.trigger }, agentIds: [...record.agentIds] };
  }

  async createWithIdempotency(input: CreateInvestigationInput & {
    actorId: string; idempotencyKey: string; requestHash: string; expiresAtMs: number;
    responseBodyFor: (record: Investigation) => string;
  }): Promise<CreateWithIdempotencyResult> {
    // No awaits in this body: the check-and-create is atomic on the event loop,
    // mirroring the Postgres advisory-lock transaction.
    const mapKey = `${input.actorId}:${input.idempotencyKey}`;
    const existing = this.idempotency.get(mapKey);
    if (existing && existing.expiresAtMs > Date.now()) {
      if (existing.requestHash !== input.requestHash) return { kind: 'conflict' };
      return { kind: 'replayed', status: existing.status, body: existing.body };
    }
    if (existing) this.idempotency.delete(mapKey);
    const record = await this.create(input);
    const body = input.responseBodyFor(record);
    this.idempotency.set(mapKey, {
      key: mapKey, actorId: input.actorId, requestHash: input.requestHash,
      status: 201, body, expiresAtMs: input.expiresAtMs,
    });
    return { kind: 'created', record, body };
  }

  async get(id: string): Promise<Investigation | null> {
    const found = this.investigations.get(id);
    return found && found.deletedAtMs == null ? { ...found } : null;
  }

  async list(siteId: string, status: InvestigationStatus | undefined, limit: number, offset: number): Promise<{ items: Investigation[]; total: number }> {
    const all = [...this.investigations.values()]
      .filter((r) => r.siteId === siteId && r.deletedAtMs == null && (status == null || r.status === status))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
    return { items: all.slice(offset, offset + limit).map((r) => ({ ...r })), total: all.length };
  }

  async transition(id: string, to: InvestigationStatus, expectedVersion: number | undefined): Promise<Investigation | 'conflict' | 'invalid' | null> {
    const found = this.investigations.get(id);
    if (!found || found.deletedAtMs != null) return null;
    if (expectedVersion != null && expectedVersion !== found.version) return 'conflict';
    if (!STATUS_TRANSITIONS[found.status].includes(to)) return 'invalid';
    found.status = to;
    found.version += 1;
    found.updatedAtMs = Date.now();
    return { ...found };
  }

  async softDelete(id: string): Promise<Investigation | null> {
    const found = this.investigations.get(id);
    if (!found || found.deletedAtMs != null) return null;
    found.deletedAtMs = Date.now();
    found.version += 1;
    found.updatedAtMs = found.deletedAtMs;
    return { ...found };
  }

  async audit(entry: Omit<AuditEntry, 'id' | 'atMs'> & { atMs?: number }): Promise<void> {
    this.auditEntries.push({ ...entry, id: randomUUID(), atMs: entry.atMs ?? Date.now() });
    if (this.auditEntries.length > 2000) this.auditEntries.splice(0, this.auditEntries.length - 2000);
  }

  async auditLog(limit: number, offset: number): Promise<{ items: AuditEntry[]; total: number }> {
    const all = [...this.auditEntries].reverse();
    return { items: all.slice(offset, offset + limit), total: all.length };
  }

  async getIdempotency(actorId: string, key: string): Promise<IdempotencyRecord | null> {
    const mapKey = key.includes(':') && this.idempotency.has(key) ? key : `${actorId}:${key}`;
    const record = this.idempotency.get(mapKey);
    if (!record) return null;
    if (record.expiresAtMs <= Date.now()) {
      this.idempotency.delete(mapKey);
      return null;
    }
    return record;
  }

  async putIdempotency(record: IdempotencyRecord): Promise<void> {
    this.idempotency.set(`${record.key}`, record);
  }
}
