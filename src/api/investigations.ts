import { z } from 'zod';
import type { ApiClient } from './client';
import { ApiError } from './errors';

/**
 * Backend Investigations service — the ONLY data path for the Investigations
 * module. The Postgres-backed API is authoritative; this layer holds no
 * copies. (The simulation kernel's local "Incidents" workflow is a separate
 * modelling surface and is deliberately untouched.)
 *
 * Concurrency contract:
 * - creates send an Idempotency-Key; retries reuse the SAME key (callers
 *   keep it until the server confirms), so a timed-out create can be safely
 *   retried without duplicates — the server replays the original response;
 * - status transitions send the record's current `version`
 *   (expectedVersion); a 409 VERSION_CONFLICT means someone else moved
 *   first — the UI must refetch and show the newer state, never overwrite.
 */

export const INVESTIGATION_STATUSES = ['created', 'planning', 'awaiting_approval', 'completed', 'rejected', 'cancelled'] as const;
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];
export const AGENT_IDS = ['power', 'deepwater', 'production', 'engineering', 'maintenance', 'safety'] as const;
export type AgentId = (typeof AGENT_IDS)[number];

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

export interface SiteSummary {
  id: string;
  name: string;
}

export interface InvestigationListPage {
  items: Investigation[];
  total: number;
  limit: number;
  offset: number;
}

export interface CreateInvestigationInput {
  title: string;
  trigger: Record<string, unknown>;
  snapshotId?: string;
  agentIds?: AgentId[];
}

const investigationSchema = z.object({
  id: z.string(),
  siteId: z.string(),
  title: z.string(),
  status: z.enum(INVESTIGATION_STATUSES),
  trigger: z.record(z.unknown()),
  snapshotId: z.string().nullable(),
  agentIds: z.array(z.string()),
  createdBy: z.string(),
  version: z.number(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  deletedAtMs: z.number().nullable(),
}).passthrough();

const listSchema = z.object({
  data: z.array(investigationSchema),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
});

const recordSchema = z.object({ data: investigationSchema });

const auditEntrySchema = z.object({
  id: z.string(),
  atMs: z.number(),
  actorId: z.string(),
  role: z.string(),
  siteId: z.string().nullable(),
  action: z.string(),
  outcome: z.string(),
  requestId: z.string(),
}).passthrough();

const sitesSchema = z.object({
  data: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()),
  total: z.number(),
});

const auditLogSchema = z.object({
  data: z.array(auditEntrySchema),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
});

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw ApiError.invalidResponse(`API returned an unexpected ${what} payload: ${result.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')}`);
  }
  return result.data;
}

export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class InvestigationsService {
  constructor(private readonly client: ApiClient) {}

  async ready(signal?: AbortSignal): Promise<unknown> {
    return this.client.get('/ready', { signal });
  }

  /** Sites the authenticated principal may access (enforced server-side). */
  async listSites(signal?: AbortSignal): Promise<SiteSummary[]> {
    const raw = await this.client.get('/sites', { signal });
    return parse(sitesSchema, raw, 'site list').data;
  }

  async list(
    siteId: string,
    options: { status?: InvestigationStatus; limit?: number; offset?: number; signal?: AbortSignal } = {},
  ): Promise<InvestigationListPage> {
    const params = new URLSearchParams();
    if (options.status) params.set('status', options.status);
    params.set('limit', String(options.limit ?? 50));
    params.set('offset', String(options.offset ?? 0));
    const raw = await this.client.get(`/investigations?${params.toString()}`, { siteId, signal: options.signal });
    const page = parse(listSchema, raw, 'investigation list');
    return { items: page.data, total: page.total, limit: page.limit, offset: page.offset };
  }

  async get(siteId: string, id: string, signal?: AbortSignal): Promise<Investigation> {
    const raw = await this.client.get(`/investigations/${encodeURIComponent(id)}`, { siteId, signal });
    return parse(recordSchema, raw, 'investigation').data;
  }

  /**
   * Create with the given idempotency key. On TIMEOUT/NETWORK_ERROR the
   * outcome is uncertain — retry with the SAME key (and same input) to get
   * the original record back instead of a duplicate.
   */
  async create(siteId: string, input: CreateInvestigationInput, idempotencyKey: string, signal?: AbortSignal): Promise<Investigation> {
    const raw = await this.client.post('/investigations', {
      siteId,
      idempotencyKey,
      body: {
        title: input.title,
        trigger: input.trigger,
        ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
        ...(input.agentIds && input.agentIds.length > 0 ? { agentIds: input.agentIds } : {}),
      },
      signal,
    });
    return parse(recordSchema, raw, 'created investigation').data;
  }

  async transition(
    siteId: string,
    id: string,
    status: InvestigationStatus,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<Investigation> {
    const raw = await this.client.patch(`/investigations/${encodeURIComponent(id)}/status`, {
      siteId,
      body: { status, expectedVersion },
      signal,
    });
    return parse(recordSchema, raw, 'transitioned investigation').data;
  }

  /** Signal the Temporal approval gate (best-effort server-side; 409 when Temporal is not configured). */
  async signalApproval(siteId: string, id: string, decision: { approved: boolean; by?: string; reason?: string }, signal?: AbortSignal): Promise<void> {
    await this.client.post(`/investigations/${encodeURIComponent(id)}/approval`, { siteId, body: decision, signal });
  }

  async remove(siteId: string, id: string, signal?: AbortSignal): Promise<Investigation> {
    const raw = await this.client.delete(`/investigations/${encodeURIComponent(id)}`, { siteId, signal });
    return parse(recordSchema, raw, 'deleted investigation').data;
  }

  async auditLog(options: { limit?: number; offset?: number; signal?: AbortSignal } = {}): Promise<{ items: AuditEntry[]; total: number }> {
    const params = new URLSearchParams({ limit: String(options.limit ?? 50), offset: String(options.offset ?? 0) });
    const raw = await this.client.get(`/audit-log?${params.toString()}`, { signal: options.signal });
    const page = parse(auditLogSchema, raw, 'audit log');
    return { items: page.data, total: page.total };
  }
}
