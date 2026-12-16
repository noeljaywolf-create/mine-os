#!/usr/bin/env node
/**
 * Encrypted-at-rest-aware database backup helper (no new dependencies).
 *
 *   node scripts/db-backup.mjs [--out DIR]
 *
 * Requires pg_dump on PATH and DATABASE_URL. Writes a compressed custom-format
 * dump to DIR (default ./backups) with a timestamped name plus a SHA-256
 * checksum file for integrity verification. Encryption is delegated to the
 * storage layer / a wrapper (e.g. pipe through `openssl enc` or store on an
 * encrypted volume) because key management must not live in this script.
 *
 * Windows note: redirect binary output through the process, never through
 * PowerShell `>` (which re-encodes as UTF-16 and corrupts the dump).
 *
 * Exit codes: 0 success, 1 configuration/tool error, 2 dump failure.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const outArgIdx = process.argv.indexOf('--out');
const outDir = resolve(outArgIdx >= 0 ? (process.argv[outArgIdx + 1] ?? 'backups') : 'backups');
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('FATAL: DATABASE_URL is required.');
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const file = resolve(outDir, `mineos-${stamp}.dump`);

const child = spawn('pg_dump', ['-Fc', '--no-owner', '--no-privileges', file, databaseUrl], { stdio: ['ignore', 'inherit', 'inherit'] });
child.on('error', (err) => {
  console.error(`FATAL: could not run pg_dump (${err.message}). Is it installed and on PATH?`);
  process.exit(1);
});
child.on('close', (code) => {
  if (code !== 0) {
    console.error(`pg_dump failed with exit code ${code}`);
    process.exit(2);
  }
  const hash = createHash('sha256');
  const readStream = createWriteStream(`${file}.sha256`);
  const stream = createReadStream(file);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('end', () => {
    readStream.end(`${hash.digest('hex')}  ${file.split(/[\\/]/).pop()}\n`);
    console.log(`Backup written: ${file}`);
    console.log(`Checksum written: ${file}.sha256`);
    console.log('Verify with: sha256sum -c <file>.sha256   |   Restore with: pg_restore -d "$DATABASE_URL" <file>');
  });
});
