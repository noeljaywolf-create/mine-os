import { createHash, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { actorCanAccessSite, authenticate, roleAtLeast, type Actor, type ApiKeyRecord } from './auth.js';
import { MetricsRegistry } from './metrics.js';
import { looksLikeJwt, OidcVerifier } from './oidc.js';
import { InMemoryRateLimiter, type RateLimiter } from './ratelimit.js';import {
  InMemoryInvestigationRepository,
  STATUS_TRANSITIONS,
  type InvestigationRepository,
  type InvestigationStatus,
} from './store.js';
import type { InvestigationWorkflowStarter } from './temporal.js';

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
  /** DB-backed limiter for multi-instance deployments; defaults to in-memory. */
  rateLimiter?: RateLimiter;
  /** OIDC verifier (env OIDC_ISSUER/OIDC_AUDIENCE in index.ts). API keys remain accepted as machine credentials when also configured. */
  oidc?: OidcVerifier;
  /** Optional Temporal starter; when absent investigations stay 'created'. */
  temporal?: InvestigationWorkflowStarter | null;
  /** Invoked after a workflow start is durably enqueued (wire to the relay's kick). */
  onWorkflowEnqueued?: () => void;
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

const DEVICE_KINDS = ['pump', 'generator', 'feeder', 'inverter', 'valve', 'sensor', 'meter', 'gateway', 'other'] as const;

const deviceSchema = z.object({
  name: z.string().min(1).max(200),
  kind: z.enum(DEVICE_KINDS),
  externalKey: z.string().min(1).max(200).optional(),
}).strict();

const telemetrySchema = z.object({
  gatewayId: z.string().min(1).max(200).optional(),
  samples: z.array(z.object({
    deviceId: z.string().uuid(),
    metric: z.string().min(1).max(120),
    value: z.number().finite(),
    unit: z.string().max(40).optional(),
    quality: z.number().min(0).max(1).optional(),
    observedAtMs: z.number().int().positive(),
  }).strict()).min(1).max(500),
}).strict();

const approvalSchema = z.object({
  approved: z.boolean(),
  by: z.string().min(1).max(200).optional(),
  reason: z.string().max(500).optional(),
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
  const rateLimiter: RateLimiter = opts.rateLimiter ?? new InMemoryRateLimiter();
  const oidc = opts.oidc ?? null;
  const temporal = opts.temporal ?? null;

  const metrics = new MetricsRegistry();
  const app = Fastify({
    logger: opts.logger ?? false,
    genReqId: () => randomUUID(),
    bodyLimit: 262144,
    requestTimeout: 30_000,
    connectionTimeout: 10_000,
  });
  app.decorateRequest('actor', null);

  const audit = async (req: FastifyRequest, action: string, outcome: string, siteId: string | null) => {
    try {
      await repo.audit({
        actorId: req.actor?.id ?? 'anonymous',
        role: req.actor?.role ?? 'none',
        siteId,
        action,
        outcome,
        requestId: req.id,
      });
    } catch (err) {
      req.log.error(err);
    }
  };

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? req.url;
    metrics.record(req.method, route, reply.statusCode, reply.elapsedTime);
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    // API-appropriate hardening headers (JSON API: nothing should render/embed).
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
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
    let actor: Actor | null = null;
    if (oidc && looksLikeJwt(secret)) {
      actor = await oidc.verify(secret!);
      if (!actor) {
        await audit(req, 'auth', 'denied-oidc', null);
        fail(reply, 401, 'UNAUTHORIZED', 'Invalid or expired access token');
        return false;
      }
    } else if (oidc) {
      // OIDC configured: API keys still work as machine credentials, but the
      // development fallback never applies.
      actor = authenticate(secret, keys, true);
    } else {
      actor = authenticate(secret, keys, production);
    }
    if (!actor) {
      await audit(req, 'auth', 'denied', null);
      fail(reply, 401, 'UNAUTHORIZED', 'Missing or invalid credentials');
      return false;
    }
    req.actor = actor;
    const rl = await rateLimiter.consume(actor.id, rateLimitPerMin, 60000);
    if (!rl.allowed) {
      await audit(req, 'rate_limit', 'limited', null);
      reply.header('retry-after', String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))));
      fail(reply, 429, 'RATE_LIMITED', 'Rate limit exceeded');
      return false;
    }
    if (rl.degraded && req.method !== 'GET' && req.method !== 'HEAD') {
      // Shared limiter store unavailable: reads stay available under the
      // per-instance fallback, but state-changing operations (creates,
      // transitions, approvals, admin, telemetry writes) fail closed.
      await audit(req, 'rate_limit', 'store-unavailable', null);
      reply.header('retry-after', '30');
      fail(reply, 503, 'RATE_LIMIT_STORE_UNAVAILABLE', 'The shared rate-limit store is unavailable; state-changing requests are refused (fail-closed). Read-only requests continue under per-instance limits.');
      return false;
    }
    return true;
  }

  function siteScope(req: FastifyRequest, reply: FastifyReply): string | null {
    const headerSite = req.headers['x-site-id'];
    const siteId = (Array.isArray(headerSite) ? headerSite[0] : headerSite) ?? 'dev-site';
    if (!req.actor) return 'dev-site';
    if (!actorCanAccessSite(req.actor, siteId)) {
      void audit(req, 'site_access', 'denied', siteId);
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

  app.get('/ready', async (_req, reply) => {
    const probe = await repo.healthProbe();
    const limiterHealth = rateLimiter.health?.() ?? { degraded: false, lastErrorAtMs: null, failuresSinceRecovery: 0 };
    // Distinguish dependency states for operators:
    //  - not_ready : cannot serve (connectivity/read failure) -> HTTP 503
    //  - degraded  : reads work but writes fail (e.g. storage exhausted) -> HTTP 200,
    //                because read-only operation is still valuable; alerts cover writes.
    //  - ready     : all capabilities present.
    const status = !probe.connectivity || !probe.read ? 'not_ready' : !probe.write ? 'degraded' : 'ready';
    metrics.setGauge('mineos_dependency_up', { component: 'database' }, probe.connectivity ? 1 : 0);
    metrics.setGauge('mineos_dependency_up', { component: 'database_write' }, probe.write ? 1 : 0);
    metrics.setGauge('mineos_dependency_up', { component: 'rate_limiter_store' }, limiterHealth.degraded ? 0 : 1);
    metrics.setGauge('mineos_ready_status', { status }, status === 'ready' ? 1 : status === 'degraded' ? 2 : 0);
    const body = {
      status,
      checks: {
        connectivity: probe.connectivity,
        read: probe.read,
        write: probe.write,
        ...(probe.writeError ? { writeError: probe.writeError } : {}),
        storage: { databaseSizeBytes: probe.databaseSizeBytes, note: 'database size only; host disk capacity is alerted via node_exporter' },
        probeLatencyMs: probe.latencyMs,
        store: repo.kind === 'postgres' ? 'postgres' : 'in-memory (non-durable, development)',
        rateLimiter: { kind: rateLimiter.kind, degraded: limiterHealth.degraded, lastErrorAtMs: limiterHealth.lastErrorAtMs },
        temporal: { configured: temporal != null },
      },
      authConfigured: keys.length > 0 || oidc != null,
      authMethods: [...(oidc ? ['oidc'] : []), ...(keys.length > 0 ? ['api-key'] : [])],
      devFallback: keys.length === 0 && oidc == null && !production,
      temporalConfigured: temporal != null,
    };
    return reply.code(probe.connectivity && probe.read ? 200 : 503).send(body);
  });

  const guard = async (req: FastifyRequest, reply: FastifyReply) => { await requireAuth(req, reply); };

  app.get('/sites', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    // Site discovery is scoped server-side to the authenticated principal:
    // actor.sites === null → all sites; otherwise only the allowlisted ids.
    const sites = await repo.listSites(req.actor!.sites);
    return reply.code(200).send({ data: sites, total: sites.length, requestId: req.id });
  });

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
    const { items, total } = await repo.list(siteId, statusRaw as InvestigationStatus | undefined, pagination.limit, pagination.offset);
    return reply.code(200).send({ data: items, total, limit: pagination.limit, offset: pagination.offset, requestId: req.id });
  });
  app.get('/investigations/:id', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const found = await repo.get(id);
    if (!found || found.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    return reply.code(200).send({ data: found, requestId: req.id });
  });

  const maybeStartWorkflow = async (req: FastifyRequest, created: { id: string; siteId: string; title: string; trigger: Record<string, unknown>; snapshotId: string | null; agentIds: string[] }) => {
    if (!temporal) return;
    // Durable enqueue (survives crashes/Temporal outages); the relay performs
    // the actual at-least-once start. Never started inline from the request.
    await repo.enqueueWorkflowStart({
      investigationId: created.id, siteId: created.siteId, title: created.title,
      trigger: created.trigger, snapshotId: created.snapshotId, agentIds: created.agentIds,
      actor: req.actor?.id ?? 'anonymous',
    });
    opts.onWorkflowEnqueued?.();
  };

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
    const input = {
      siteId,
      title: parsed.data.title,
      trigger: parsed.data.trigger,
      snapshotId: parsed.data.snapshotId ?? null,
      agentIds: parsed.data.agentIds ? [...parsed.data.agentIds] : [...AGENT_IDS],
      createdBy: actorId,
    };

    if (typeof idemKey === 'string' && idemKey.length > 0) {
      const requestHash = createHash('sha256').update(JSON.stringify(parsed.data) + siteId).digest('hex');
      const requestId = req.id;
      const result = await repo.createWithIdempotency({
        ...input,
        actorId,
        idempotencyKey: idemKey,
        requestHash,
        expiresAtMs: Date.now() + 24 * 3600 * 1000,
        responseBodyFor: (record) => JSON.stringify({ data: record, requestId }),
      });
      if (result.kind === 'conflict') {
        return fail(reply, 409, 'IDEMPOTENCY_CONFLICT', 'Idempotency-Key was already used with a different request body');
      }
      if (result.kind === 'replayed') {
        return reply.code(result.status).header('idempotency-replayed', 'true').type('application/json').send(result.body);
      }
      await audit(req, 'investigation.create', 'created', siteId);
      await maybeStartWorkflow(req, result.record);
      return reply.code(201).type('application/json').send(result.body);
    }

    const created = await repo.create(input);
    await audit(req, 'investigation.create', 'created', siteId);
    await maybeStartWorkflow(req, created);
    return reply.code(201).send({ data: created, requestId: req.id });
  });

  app.post('/investigations/:id/approval', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const parsed = approvalSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'Request body failed validation', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    const existing = await repo.get(id);
    if (!existing || existing.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    if (!temporal) {
      return fail(reply, 409, 'TEMPORAL_NOT_CONFIGURED', 'No Temporal client is configured on this API (TEMPORAL_ADDRESS unset)');
    }
    try {
      await temporal.signalApproval(id, { approved: parsed.data.approved, by: parsed.data.by ?? req.actor!.id, reason: parsed.data.reason });
    } catch (err) {
      req.log.error(err);
      await audit(req, 'investigation.approval_signal_failed', 'temporal-unavailable', siteId);
      return fail(reply, 502, 'WORKFLOW_UNAVAILABLE', 'Could not signal the investigation workflow');
    }
    await audit(req, 'investigation.approval_signalled', parsed.data.approved ? 'approved' : 'rejected', siteId);
    return reply.code(200).send({ data: { investigationId: id, signalled: true, approved: parsed.data.approved }, requestId: req.id });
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
    const existing = await repo.get(id);
    if (!existing || existing.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    const result = await repo.transition(id, parsed.data.status, parsed.data.expectedVersion);
    if (result === null) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    if (result === 'conflict') return fail(reply, 409, 'VERSION_CONFLICT', `Expected version does not match current version ${existing.version}`);
    if (result === 'invalid') return fail(reply, 409, 'INVALID_TRANSITION', `Cannot transition from ${existing.status} to ${parsed.data.status}. Allowed: ${STATUS_TRANSITIONS[existing.status].join(', ') || 'none'}`);
    await audit(req, 'investigation.transition', `${existing.status}->${parsed.data.status}`, siteId);
    return reply.code(200).send({ data: result, requestId: req.id });
  });

  app.delete('/investigations/:id', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const { id } = req.params as { id: string };
    const existing = await repo.get(id);
    if (!existing || existing.siteId !== siteId) return fail(reply, 404, 'NOT_FOUND', `Investigation ${id} not found`);
    const deleted = await repo.softDelete(id);
    await audit(req, 'investigation.delete', 'soft-deleted', siteId);
    return reply.code(200).send({ data: deleted, requestId: req.id });
  });

  // ------------------------------------------------- industrial integration
  app.post('/devices', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const parsed = deviceSchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'Request body failed validation', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    const device = await repo.registerDevice({ siteId, name: parsed.data.name, kind: parsed.data.kind, externalKey: parsed.data.externalKey ?? null });
    await audit(req, 'device.register', device.id, siteId);
    return reply.code(201).send({ data: device, requestId: req.id });
  });

  app.get('/devices', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const devices = await repo.listDevices(siteId);
    return reply.code(200).send({ data: devices, total: devices.length, requestId: req.id });
  });

  app.post('/telemetry', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'operator')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const parsed = telemetrySchema.safeParse(req.body);
    if (!parsed.success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'Request body failed validation', parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
    }
    const maxFutureMs = Date.now() + 5 * 60_000;
    const future = parsed.data.samples.filter((s) => s.observedAtMs > maxFutureMs);
    if (future.length > 0) {
      return fail(reply, 400, 'TIMESTAMP_IN_FUTURE', `${future.length} sample(s) have observedAtMs more than 5 minutes in the future (clock skew?)`, future.map((s) => ({ deviceId: s.deviceId, observedAtMs: s.observedAtMs })));
    }
    const result = await repo.ingestTelemetry(siteId, parsed.data.samples);
    await audit(req, 'telemetry.ingest', `accepted=${result.accepted} duplicates=${result.duplicates} rejected=${result.rejected.length}`, siteId);
    // 422 when nothing was stored because devices are unknown/misassigned.
    const status = result.accepted === 0 && result.rejected.length > 0 ? 422 : 200;
    return reply.code(status).send({ data: result, gatewayId: parsed.data.gatewayId ?? null, requestId: req.id });
  });

  app.get('/telemetry', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'viewer')) return;
    const siteId = siteScope(req, reply);
    if (!siteId) return;
    const pagination = parsePagination(req, reply);
    if (!pagination) return;
    const q = req.query as Record<string, string | undefined>;
    const deviceId = q['deviceId'];
    if (deviceId !== undefined && !z.string().uuid().safeParse(deviceId).success) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'deviceId must be a UUID');
    }
    const sinceRaw = q['sinceMs'];
    const sinceMs = sinceRaw === undefined ? undefined : Number(sinceRaw);
    if (sinceMs !== undefined && (!Number.isFinite(sinceMs) || sinceMs < 0)) {
      return fail(reply, 400, 'VALIDATION_FAILED', 'sinceMs must be a non-negative number');
    }
    const items = await repo.queryTelemetry(siteId, { deviceId, sinceMs, limit: pagination.limit });
    return reply.code(200).send({ data: items, limit: pagination.limit, requestId: req.id });
  });

  app.get('/metrics', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    return reply.code(200).type('text/plain; version=0.0.4; charset=utf-8').send(metrics.renderPrometheus(process.uptime()));
  });

  app.get('/audit-log', { preHandler: guard }, async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const pagination = parsePagination(req, reply);
    if (!pagination) return;
    const { items, total } = await repo.auditLog(pagination.limit, pagination.offset);
    return reply.code(200).send({ data: items, total, limit: pagination.limit, offset: pagination.offset, requestId: req.id });
  });

  return app;
}
