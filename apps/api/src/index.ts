import { buildApp } from './app.js';
import { parseApiKeysEnv } from './auth.js';

const production = process.env['NODE_ENV'] === 'production';
const apiKeys = parseApiKeysEnv(process.env['MINEOS_API_KEYS_JSON']);

if (production && apiKeys.length === 0) {
  // Fail closed: a production API without configured keys would be wide open.
  console.error('FATAL: NODE_ENV=production requires MINEOS_API_KEYS_JSON with at least one API key.');
  process.exit(1);
}
if (!production && apiKeys.length === 0) {
  console.warn('WARNING: no API keys configured — development fallback authentication is active. Do not expose this instance.');
}

const corsOrigins = (process.env['CORS_ORIGINS'] ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const rateLimitPerMin = Number(process.env['RATE_LIMIT_PER_MIN'] ?? 120);

const app = buildApp({ apiKeys, production, corsOrigins, rateLimitPerMin, logger: true });

const port = Number(process.env['PORT'] ?? 8787);
const host = process.env['HOST'] ?? '0.0.0.0';

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    app.close().then(() => process.exit(0)).catch(() => process.exit(1));
  });
}

app.listen({ port, host }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
