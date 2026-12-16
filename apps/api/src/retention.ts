import { Pool } from 'pg';

/**
 * Retention job (run daily via cron/systemd timer, e.g. from deploy docs):
 *   DATABASE_URL=... TELEMETRY_RETENTION_DAYS=365 npm run db:retention
 * High-volume telemetry is archived/pruned per policy; idempotency keys past
 * their TTL and stale rate-limit windows are removed. Audit log and
 * investigations are retained (soft delete only) and are never touched here.
 */
const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  console.error('FATAL: DATABASE_URL is required.');
  process.exit(1);
}
const retentionDays = Number(process.env['TELEMETRY_RETENTION_DAYS'] ?? 365);
if (!Number.isInteger(retentionDays) || retentionDays < 1) {
  console.error('FATAL: TELEMETRY_RETENTION_DAYS must be a positive integer.');
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl, statement_timeout: 60_000 });
try {
  const telemetry = await pool.query(
    `DELETE FROM telemetry_samples WHERE observed_at < now() - ($1::int * interval '1 day')`,
    [retentionDays],
  );
  const idempotency = await pool.query('DELETE FROM idempotency_keys WHERE expires_at < now()');
  const rateWindows = await pool.query(`DELETE FROM rate_windows WHERE window_start < now() - interval '1 day'`);
  console.log(`Retention complete: telemetry=${telemetry.rowCount ?? 0} (older than ${retentionDays}d), idempotency=${idempotency.rowCount ?? 0}, rate_windows=${rateWindows.rowCount ?? 0}`);
} catch (err) {
  console.error('Retention failed:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
