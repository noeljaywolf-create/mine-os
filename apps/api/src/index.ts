import { Pool } from 'pg';
import { buildApp } from './app.js';
import { parseApiKeysEnv } from './auth.js';
import { OidcVerifier } from './oidc.js';
import { InMemoryRateLimiter, PostgresRateLimiter, ResilientRateLimiter, type RateLimiter } from './ratelimit.js';
import { InMemoryInvestigationRepository, type InvestigationRepository } from './store.js';
import { PostgresInvestigationRepository } from './store.postgres.js';
import { TemporalInvestigationStarter } from './temporal.js';
import { WorkflowRelay } from './workflowRelay.js';

const production = process.env['NODE_ENV'] === 'production';
const apiKeys = parseApiKeysEnv(process.env['MINEOS_API_KEYS_JSON']);
const oidc = OidcVerifier.fromEnv();
const databaseUrl = process.env['DATABASE_URL'];

if (production && apiKeys.length === 0 && !oidc) {
  // Fail closed: a production API without configured identity would be wide open.
  console.error('FATAL: NODE_ENV=production requires MINEOS_API_KEYS_JSON and/or OIDC_ISSUER+OIDC_AUDIENCE.');
  process.exit(1);
}
if (production && !databaseUrl) {
  // Fail closed: production records must be durable and multi-instance safe.
  console.error('FATAL: NODE_ENV=production requires DATABASE_URL (Postgres). In-memory storage is development-only.');
  process.exit(1);
}
if (!production && apiKeys.length === 0 && !oidc) {
  console.warn('WARNING: no API keys or OIDC configured — development fallback authentication is active. Do not expose this instance.');
}
if (!databaseUrl) {
  console.warn('WARNING: DATABASE_URL unset — using the non-durable in-memory repository (development only).');
}

let repository: InvestigationRepository;
let rateLimiter: RateLimiter;
if (databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: Number(process.env['PG_POOL_MAX'] ?? 10),
    connectionTimeoutMillis: Number(process.env['PG_CONN_TIMEOUT_MS'] ?? 5000),
    query_timeout: Number(process.env['PG_QUERY_TIMEOUT_MS'] ?? 10000),
    statement_timeout: Number(process.env['PG_STATEMENT_TIMEOUT_MS'] ?? 10000),
    idleTimeoutMillis: 30000,
  });
  repository = new PostgresInvestigationRepository(pool);
  // Shared-store limiter is required for multi-instance deployments. The
  // in-memory option exists only for single-instance installations and
  // diagnostics; it is never chosen implicitly when DATABASE_URL is set.
  const limiterStore = process.env['RATE_LIMIT_STORE'] ?? 'postgres';
  if (limiterStore === 'memory') {
    console.warn('WARNING: RATE_LIMIT_STORE=memory — rate limits are per-process and NOT enforced across instances.');
    rateLimiter = new InMemoryRateLimiter();
  } else {
    // Degrades to per-instance limiting when the shared store is unavailable;
    // state-changing requests then fail closed (see app.ts / docs).
    rateLimiter = new ResilientRateLimiter(new PostgresRateLimiter(pool));
  }
  console.log(`Postgres repository configured (${new URL(databaseUrl).host}); rate limiter: ${rateLimiter.kind}.`);
} else {
  repository = new InMemoryInvestigationRepository();
  rateLimiter = new InMemoryRateLimiter();
}

const corsOrigins = (process.env['CORS_ORIGINS'] ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const rateLimitPerMin = Number(process.env['RATE_LIMIT_PER_MIN'] ?? 120);
const temporal = TemporalInvestigationStarter.fromEnv();
if (temporal) console.log('Temporal workflow starter configured (starts are durably enqueued and relayed with retries).');
const workflowRelay = temporal ? new WorkflowRelay(repository, temporal) : null;

const app = buildApp({ apiKeys, oidc: oidc ?? undefined, production, corsOrigins, rateLimitPerMin, repository, rateLimiter, temporal, onWorkflowEnqueued: workflowRelay ? () => workflowRelay.kick() : undefined, logger: true });
workflowRelay?.start();

const port = Number(process.env['PORT'] ?? 8787);
const host = process.env['HOST'] ?? '0.0.0.0';

let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    workflowRelay?.stop();
    app.close()
      .then(async () => {
        await repository.close().catch(() => undefined);
        process.exit(0);
      })
      .catch(() => process.exit(1));
  });
}

app.listen({ port, host }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
