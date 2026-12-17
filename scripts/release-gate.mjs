#!/usr/bin/env node
/**
 * MINE OS release acceptance gate.
 *
 *   node scripts/release-gate.mjs [--skip-e2e-note]
 *
 * Fails (exit 1) when any of these fail:
 *  - typecheck       root, API, core-runtime
 *  - tests           API suite (incl. Postgres suite when MINEOS_TEST_DATABASE_URL is set)
 *                    and the full frontend Vitest suite
 *  - builds          SPA production build and API build
 *  - deployment      docker compose production config validates; deploy/*.sh pass bash -n
 *  - security        npm audit: no critical advisories, highs within the accepted ceiling;
 *                    image SARIF reports (if present) within the accepted error-level ceiling
 *  - documentation   required release documents exist and are non-empty
 *
 * A PASS means "no regression relative to the accepted baseline", not "zero
 * findings": the security ceilings are the accepted, documented limits and
 * must ratchet down as findings are fixed. The E2E browser suite is NOT part
 * of this gate while it remains unstable (see the acceptance matrix); adding
 * it would either fail the gate non-deterministically or need retries, both
 * of which hide the truth.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';

const results = [];
function run(label, command, args, opts = {}) {
  process.stdout.write(`\n== ${label}: ${command} ${args.join(' ')}\n`);
  const started = Date.now();
  const res = spawnSync(command, args, { stdio: 'inherit', shell: opts.shell ?? (process.platform === 'win32'), env: { ...process.env, ...(opts.env ?? {}) } });
  const ok = (res.status ?? 1) === 0;
  results.push({ label, ok, seconds: Math.round((Date.now() - started) / 1000) });
  return ok;
}
function check(label, fn) {
  try {
    const detail = fn();
    results.push({ label, ok: true, detail });
  } catch (err) {
    results.push({ label, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}

// ---------------------------------------------------------------- typecheck
run('typecheck root', 'npm', ['run', 'typecheck']);
run('typecheck api', 'npm', ['run', 'typecheck', '--workspace=@mine-os/api']);
run('typecheck core-runtime', 'npx', ['tsc', '-p', 'apps/core-runtime/tsconfig.json', '--noEmit']);

// -------------------------------------------------------------------- tests
run('api tests', 'npm', ['test', '--workspace=@mine-os/api']);
run('frontend tests', 'npx', ['vitest', 'run'], { env: { NODE_OPTIONS: '--max-old-space-size=4096' } });

// ------------------------------------------------------------------- builds
run('spa build', 'npm', ['run', 'build'], { env: { NODE_OPTIONS: '--max-old-space-size=4096' } });
run('api build', 'npm', ['run', 'build', '--workspace=@mine-os/api']);

// ----------------------------------------------------- deployment checks
run('compose config', 'docker', ['compose', '--env-file', '.env.production.example', '-f', 'docker-compose.production.yml', 'config', '--quiet'], {
  env: { POSTGRES_PASSWORD: 'gate-check-only' },
});
const scripts = ['deploy/_common.sh', 'deploy/install.sh', 'deploy/upgrade.sh', 'deploy/rollback.sh', 'deploy/backup.sh', 'deploy/restore.sh', 'deploy/uninstall.sh'];
const bashCandidates = process.platform === 'win32' ? ['C:\\Program Files\\Git\\bin\\bash.exe'] : ['bash'];
const bash = bashCandidates.find((p) => existsSync(p) || spawnSync(p, ['--version']).status === 0);
if (bash) {
  for (const script of scripts) run(`bash syntax ${script}`, bash, ['-n', script], { shell: false });
} else {
  results.push({ label: 'bash syntax deploy scripts', ok: true, detail: 'SKIPPED (bash not available on this host)' });
}

// ----------------------------------------------------------------- security
const audit = spawnSync('npm', ['audit', '--omit=dev', '--json'], { shell: process.platform === 'win32', encoding: 'utf8' });
try {
  const report = JSON.parse(audit.stdout);
  const counts = report.metadata?.vulnerabilities ?? {};
  check('dependency advisories within ceiling', () => {
    if ((counts.critical ?? 0) > 0) throw new Error(`${counts.critical} critical advisories (ceiling 0)`);
    if ((counts.high ?? 0) > 10) throw new Error(`${counts.high} high advisories (ceiling 10; documented majors pending)`);
    return `${counts.critical ?? 0} critical, ${counts.high ?? 0} high, ${counts.moderate ?? 0} moderate`;
  });
} catch {
  results.push({ label: 'dependency advisories within ceiling', ok: false, detail: 'npm audit output not parseable' });
}
const SARIF = ['docs/releases/image-scan-api.sarif', 'docs/releases/image-scan-web.sarif'];
let errorLevel = 0;
let sarifReadable = true;
for (const file of SARIF) {
  if (!existsSync(file)) { sarifReadable = false; continue; }
  const sarif = JSON.parse(readFileSync(file, 'utf8'));
  for (const runItem of sarif.runs ?? []) {
    for (const result of runItem.results ?? []) if (result.level === 'error') errorLevel += 1;
  }
}
check('image scan error-level findings within ceiling', () => {
  if (!sarifReadable) throw new Error('SARIF reports missing — regenerate with docker scout (scripts docs)');
  if (errorLevel > 150) throw new Error(`${errorLevel} error-level findings (ceiling 150; must ratchet down)`);
  return `${errorLevel} error-level findings (ceiling 150)`;
});

// ------------------------------------------------------------ documentation
const REQUIRED_DOCS = [
  'docs/releases/ENTERPRISE-PILOT-V1-RELEASE-REPORT.md',
  'docs/releases/RELEASE-NOTES.md',
  'docs/releases/RELEASE-ACCEPTANCE-MATRIX.md',
  'docs/releases/KNOWN-LIMITATIONS.md',
  'docs/deployment/SITE-INSTALLATION-GUIDE.md',
  'docs/deployment/NETWORK-AND-SECURITY.md',
  'docs/deployment/MINING-SITE-COMMISSIONING.md',
  'docs/deployment/CUSTOMER-DEPLOYMENT-PACKAGE.md',
  'docs/operations/INCIDENT-RESPONSE.md',
  'docs/operations/RUNBOOK.md',
];
check('release documentation complete', () => {
  const missing = REQUIRED_DOCS.filter((f) => !existsSync(f) || statSync(f).size === 0);
  if (missing.length) throw new Error(`missing/empty: ${missing.join(', ')}`);
  return `${REQUIRED_DOCS.length} required documents present`;
});

// ------------------------------------------------------------------ summary
console.log('\n================ RELEASE GATE SUMMARY ================');
for (const r of results) {
  const suffix = r.detail ? ` (${r.detail})` : r.seconds != null ? ` (${r.seconds}s)` : '';
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}${suffix}`);
}
const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0
  ? '\nGATE: PASS - release criteria satisfied (tag when the acceptance matrix is fully green).'
  : `\nGATE: FAIL - ${failed.length} check(s) failed. No release tag.`);
process.exit(failed.length === 0 ? 0 : 1);
