import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorCanAccessSite, authenticate, roleAtLeast, type Actor, type ApiKeyRecord } from './auth.js';
import {
  InMemoryInvestigationRepository,
  STATUS_TRANSITIONS,
  type InvestigationRepository,
  type InvestigationStatus,
} from './store.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor | null;
  }
}

export interface BuildAppOptions {
  apiKeys?: ApiKeyRecord[];
  /** Fail-closed mode: no dev fallback authentication. */
  production?: boolean;
  rateLimitPerMin?: number;
  corsOrigins?: string[];
  repository?: InvestigationRepository;
  logger?: boolean;
}

const AGENT_IDS = ['power', 'deepwater', 'production', 'engineering', 'maintenance', 'safety'] as const;
const STATUSES = ['created', 'planning', 'awaiting_approval', 'completed', 'rejected', 'cancelled'] as const;

const createSchema = z.object({
  title: z.string().min(1).max(200),
  trigger: z.record(z.unknown()),
  snapshotId: z.string().max(200).optional(),
  agentIds: z.array(z.enum(AGENT_IDS)).max(6).optional(),
  siteId: z.string().min(1).max(120).optional(),
}).strict();

const transitionSchema = z.object({
  status: z.enum(STATUSES),
  expectedVersion: z.number().int().positive().optional(),
}).strict();

function fail(reply: FastifyReply, status: number, code: string, message: string, details?: unknown) {
  return reply.code(status).send({
    error: { code, message, requestId: reply.request.id, ...(details !== undefined ? { details } : {}) },
  });
}

function parsePagination(req: FastifyRequest, reply: FastifyReply): { limit: number; offset: number } | null {
  const q = req.query as Record<string, string | undefined>;
  const limitRaw = q['limit'] === undefined ? 50 : Number(q['limit']);
  const offsetRaw = q['offset'] === undefined ? 0 : Number(q['offset']);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 200 || !Number.isInteger(offsetRaw) || offsetRaw < 0) {
    fail(reply, 400, 'VALIDATION_FAILED', 'limit must be an integer in [1,200] and offset an integer >= 0');
    return null;
  }
  return { limit: limitRaw, offset: offsetRaw };
}

export function buildApp(opts: BuildAppOptions = {}): FastifyInstance {
  const production = opts.production ?? process.env['NODE_ENV'] === 'production';
  const keys = opts.apiKeys ?? [];
  const rateLimitPerMin = opts.rateLimitPerMin ?? 120;
  const corsOrigins = opts.corsOrigins ?? [];
  const repo: InvestigationRepository = opts.repository ?? new InMemoryInvestigationRepository();

  const app = Fastify({
    logger: opts.logger ?? false,
    genReqId: () => randomUUID(),
    bodyLimit: 262144,
  });
  app.decorateRequest('actor', null);

  const rateBuckets = new Map<string, { windowStartMs: number; count: number }>();
  const idempotencyInFlight = new Map<string, Promise<void>>();

  const audit = (req: FastifyRequest, action: string, outcome: string, siteId: string | null) => {
    repo.audit({
      actorId: req.actor?.id ?? 'anonymous',
      role: req.actor?.role ?? 'none',
      siteId,
      action,
      outcome,
      requestId: req.id,
    });
  };

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-headers', 'authorization, content-type, idempotency-key, x-site-id');
      reply.header('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      reply.header('vary', 'Origin');
    }
  });

  app.options('/*', async (_req, reply) => reply.code(204).send());

  app.setNotFoundHandler((req, reply) => fail(reply, 404, 'NOT_FOUND', `No route for ${req.method} ${req.url}`));

  app.setErrorHandler((err, req, reply) => {
    const e = err as Error & { statusCode?: number };
    const status = e.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    return fail(reply, status, status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED', status >= 500 ? 'Internal error' : e.message);
  });

  async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (req.url === '/health' || req.url === '/ready') return true;
    const header = req.headers.authorization;
    const secret = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
    const actor = authenticate(secret, keys, production);
    if (!actor) {
      audit(req, 'auth', 'denied', null);
      fail(reply, 401, 'UNAUTHORIZED', 'Missing or invalid API key');
      return false;
    }
    req.actor = actor;
    const bucketKey = actor.id;
    const now = Date.now();
    const bucket = rateBuckets.get(bucketKey);
    if (!bucket || now - bucket.windowStartMs >= 60000) {
      rateBuckets.set(bucketKey, { windowStartMs: now, count: 1 });
    } else {
      bucket.count += 1;
      if (bucket.count > rateLimitPerMin) {
        audit(req, 'rate_limit', 'limited', null);
        reply.header('retry-after', String(Math.ceil((bucket.windowStartMs + 60000 - now) / 1000)));
        fail(reply, 429, 'RATE_LIMITED', 'Rate limit exceeded');
        return false;
      }
    }
    return true;
  }

  function siteScope(req: FastifyRequest, reply: FastifyReply): string | null {
    const headerSite = req.headers['x-site-id'];
    const siteId = (Array.isArray(headerSite) ? headerSite[0] : headerSite) ?? 'dev-site';
    if (!req.actor) return 'dev-site';
    if (!actorCanAccessSite(req.actor, siteId)) {
      audit(req, 'site_access', 'denied', siteId);
      fail(reply, 403, 'SITE_FORBIDDEN', `Actor ${req.actor.id} has no access to site ${siteId}`);
      return null;
    }
    return siteId;
  }

  function requireRole(req: FastifyRequest, reply: FastifyReply, minimum: 'viewer' | 'operator' | 'admin'): boolean {
    if (!req.actor || !roleAtLeast(req.actor, minimum)) {
      fail(reply, 403, 'FORBIDDEN', `This operation requires at least the ${minimum} role`);
      return false;
    }
    return true;
  }

  app.get('/health', async () => ({ status: 'ok', service: 'mine-os-api' }));

  app.get('/ready', async () => ({
    status: 'ready',
    checks: { store: repo instanceof InMemoryInvestigationRepository ? 'in-memory (non-durable, development)' : 'repository' },
    authConfigured: keys.length > 0,
    devFallback: keys.length === 0 && !production,
  }));

  const guard = async (req: FastifyRequest, reply: FastifyReply) => { await requireAuth(req, reply); };

  app.get('/investigations', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const pagination = parsePagination(req, reply);
    if (!pagination) return;
    const q = req.query as Record<string, string | undefined>;
    const statusRaw = q['status'];
    if (statusRaw !== undefined && !(STATUSES as readonly string[]).includes(statusRaw)) {
      return fail(reply, 400, 'VALIDATION_FAILED', `Unknown status filter: ${statusRaw}`);
    }
    const { items, total } = repo.list(siteId, statusRaw as InvestigationStatus | undefined, pagination.limit, pagination.offset);
    return reply.code(200).send({ data: items, total, limit: pagination.limit, offset: pagination.offset, requestId: req.id });
  });
  app.get('/investigations/:id', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const found = repo.get(id);
    if (!found || found.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    return reply.code(200).send({ data: found, requestId: req.id });
  });

  app.post('/investigations', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'Request body failed validation', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    if (parsed.data.siteId && parsed.data.siteId !== siteId) {
      return fail(reply, 400, 'SITE_MISMATCH', 'Body siteId must match X-Site-Id header');
    }
    const idemKey = req.headers['idempotency-key'];
    const actorId = req.actor!.id;
    const createOne = () => repo.create({
      siteId,
      title: parsed.data.title,
      trigger: parsed.data.trigger,
      snapshotId: parsed.data.snapshotId ?? null,
      agentIds: parsed.data.agentIds ? [...parsed.data.agentIds] : [...AGENT_IDS],
      createdBy: actorId,
    });

    if (typeof idemKey === 'string' && idemKey.length > 0) {
      const requestHash = createHash('sha256').update(JSON.stringify(parsed.data) + siteId).digest('hex');
      const existing = repo.getIdempotency(actorId, idemKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return fail(reply, 409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key was already used with a different request body');
        }
        return reply.code(existing.status).header('idempotency-replayed', 'true').type('application/json').send(existing.body);
      }
      const inFlightKey = `${actorId}:${idemKey}`;
      const pending = idempotencyInFlight.get(inFlightKey);
      if (pending) {
        await pending;
        const replayed = repo.getIdempotency(actorId, idemKey);
        if (replayed) return reply.code(replayed.status).header('idempotency-replayed', 'true').type('application/json').send(replayed.body);
      }
      let release!: () => void;
      idempotencyInFlight.set(inFlightKey, new Promise<void>((resolve) => { release = resolve; }));
      try {
        const created = createOne();
        audit(req, 'investigation.create', 'created', siteId);
        const body = JSON.stringify({ data: created, requestId: req.id });
        repo.putIdempotency({ key: inFlightKey, actorId, requestHash, status: 201, body, expiresAtMs: Date.now() + 24 * 3600 * 1000 });
        return reply.code(201).type('application/json').send(body);
      } finally {
        idempotencyInFlight.delete(inFlightKey);
        release();
      }
    }

    const created = createOne();
    audit(req, 'investigation.create', 'created', siteId);
    return reply.code(201).send({ data: created, requestId: req.id });
  });

  app.patch('/investigations/:id/status', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const parsed = transitionSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'Request body failed validation', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    const existing = repo.get(id);
    if (!existing || existing.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    const result = repo.transition(id, parsed.data.status, parsed.data.expectedVersion);
    if (result === null) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    if (result === 'conflict') return fail(reply, 409, 'VERSION_CONFLICT', `Expected version does not match current version ${existing.version}`);
    if (result === 'invalid') return fail(reply, 409, 'INVALID_TRANSITION', `Cannot transition from ${existing.status} to ${parsed.data.status}. Allowed: ${STATUS_TRANSITIONS[existing.status].join(', ') || 'none'}`);
    audit(req, 'investigation.transition', `${existing.status}->${parsed.data.status}`, siteId);
    return reply.code(200).send({ data: result, requestId: req.id });
  });

  app.delete('/investigations/:id', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const existing = repo.get(id);
    if (!existing || existing.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    const deleted = repo.softDelete(id);
    audit(req, 'investigation.delete', 'soft-deleted', siteId);
    return reply.code(200).send({ data: deleted, requestId: req.id });
  });

  app.get('/audit-log', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const pagination = parsePagination(req, reply);
    if (!pagination) return;
    const { items, total } = repo.auditLog(pagination.limit, pagination.offset);
    return reply.code(200).send({ data: items, total, limit: pagination.limit, offset: pagination.offset, requestId: req.id });
  });

  return app;
}
