import { randomUUID } from 'node:crypto';

/**
 * Persistence seam. Routes depend only on this interface; the production
 * implementation is Postgres (see db/schema.sql) behind the same contract.
 * The in-memory implementation below is for local development and tests —
 * it makes no durability claim.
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

export interface InvestigationRepository {
  create(input: {
    siteId: string;
    title: string;
    trigger: Record<string, unknown>;
    snapshotId: string | null;
    agentIds: string[];
    createdBy: string;
  }): Investigation;
  get(id: string): Investigation | null;
  list(siteId: string, status: InvestigationStatus | undefined, limit: number, offset: number): { items: Investigation[]; total: number };
  /** Optimistic-locking transition. Returns null when missing/deleted, 'conflict' on version mismatch, 'invalid' on illegal transition. */
  transition(id: string, to: InvestigationStatus, expectedVersion: number | undefined): Investigation | 'conflict' | 'invalid' | null;
  softDelete(id: string): Investigation | null;
  audit(entry: Omit<AuditEntry, 'id' | 'atMs'> & { atMs?: number }): void;
  auditLog(limit: number, offset: number): { items: AuditEntry[]; total: number };
  getIdempotency(actorId: string, key: string): IdempotencyRecord | null;
  putIdempotency(record: IdempotencyRecord): void;
}

export class InMemoryInvestigationRepository implements InvestigationRepository {
  private investigations = new Map<string, Investigation>();
  private auditEntries: AuditEntry[] = [];
  private idempotency = new Map<string, IdempotencyRecord>();

  create(input: Parameters<InvestigationRepository['create']>[0]): Investigation {
    const now = Date.now();
    const record: Investigation = {
      id: randomUUID(),
      siteId: input.siteId,
      title: input.title,
      status: 'created',
      trigger: input.trigger,
      snapshotId: input.snapshotId,
      agentIds: input.agentIds,
      createdBy: input.createdBy,
      version: 1,
      createdAtMs: now,
      updatedAtMs: now,
      deletedAtMs: null,
    };
    this.investigations.set(record.id, record);
    return { ...record };
  }

  get(id: string): Investigation | null {
    const found = this.investigations.get(id);
    return found && found.deletedAtMs == null ? { ...found } : null;
  }

  list(siteId: string, status: InvestigationStatus | undefined, limit: number, offset: number): { items: Investigation[]; total: number } {
    const all = [...this.investigations.values()]
      .filter((r) => r.siteId === siteId && r.deletedAtMs == null && (status == null || r.status === status))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
    return { items: all.slice(offset, offset + limit).map((r) => ({ ...r })), total: all.length };
  }

  transition(id: string, to: InvestigationStatus, expectedVersion: number | undefined): Investigation | 'conflict' | 'invalid' | null {
    const found = this.investigations.get(id);
    if (!found || found.deletedAtMs != null) return null;
    if (expectedVersion != null && expectedVersion !== found.version) return 'conflict';
    if (!STATUS_TRANSITIONS[found.status].includes(to)) return 'invalid';
    found.status = to;
    found.version += 1;
    found.updatedAtMs = Date.now();
    return { ...found };
  }

  softDelete(id: string): Investigation | null {
    const found = this.investigations.get(id);
    if (!found || found.deletedAtMs != null) return null;
    found.deletedAtMs = Date.now();
    found.version += 1;
    found.updatedAtMs = found.deletedAtMs;
    return { ...found };
  }

  audit(entry: Omit<AuditEntry, 'id' | 'atMs'> & { atMs?: number }): void {
    this.auditEntries.push({ ...entry, id: randomUUID(), atMs: entry.atMs ?? Date.now() });
    if (this.auditEntries.length > 2000) this.auditEntries.splice(0, this.auditEntries.length - 2000);
  }

  auditLog(limit: number, offset: number): { items: AuditEntry[]; total: number } {
    const all = [...this.auditEntries].reverse();
    return { items: all.slice(offset, offset + limit), total: all.length };
  }

  getIdempotency(actorId: string, key: string): IdempotencyRecord | null {
    const record = this.idempotency.get(`${actorId}:${key}`);
    if (!record) return null;
    if (record.expiresAtMs <= Date.now()) {
      this.idempotency.delete(`${actorId}:${key}`);
      return null;
    }
    return record;
  }

  putIdempotency(record: IdempotencyRecord): void {
    this.idempotency.set(`${record.key}`, record);
  }
}
