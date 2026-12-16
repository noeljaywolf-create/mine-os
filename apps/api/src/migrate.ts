import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

/**
 * Apply db/schema.sql to DATABASE_URL (idempotent DDL: CREATE ... IF NOT
 * EXISTS throughout). Run before first start and after schema changes:
 *   npm run db:migrate   (workspace @mine-os/api)
 * For already-deployed databases, review schema.sql diffs and apply manual
 * ALTER statements deliberately — this script never drops or rewrites data.
 */
const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  console.error('FATAL: DATABASE_URL is required to run migrations.');
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url)); // src/ under tsx, dist/ when built
const schemaPath = resolve(here, '../db/schema.sql');
const sql = readFileSync(schemaPath, 'utf8');

const pool = new Pool({ connectionString: databaseUrl });
try {
  await pool.query(sql);
  console.log(`Migration applied from ${schemaPath}`);
} catch (err) {
  console.error('Migration failed:', err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
