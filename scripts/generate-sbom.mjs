#!/usr/bin/env node
/**
 * Dependency-free CycloneDX 1.5 SBOM generator for the MINE OS npm workspaces.
 *
 *   node scripts/generate-sbom.mjs [--out docs/releases/SBOM.cdx.json]
 *
 * Reads package-lock.json (lockfile v3) and emits one component per resolved
 * npm package with a purl, grouped by top-level dependency. Container image
 * layers are not included (see the image scan report for that).
 */
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const out = resolve(outIdx >= 0 ? (args[outIdx + 1] ?? 'docs/releases/SBOM.cdx.json') : 'docs/releases/SBOM.cdx.json');

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const root = JSON.parse(readFileSync('package.json', 'utf8'));
const packages = lock.packages ?? {};

const components = [];
const seen = new Set();
for (const [path, meta] of Object.entries(packages)) {
  if (!path.startsWith('node_modules/') || !meta?.version) continue;
  // Nested paths encode the dependency chain; the package name is the tail.
  const name = path.split('node_modules/').pop();
  const key = `${name}@${meta.version}`;
  if (!name || seen.has(key)) continue;
  seen.add(key);
  const purl = `pkg:npm/${name.replace('@', '%40').replace('/', '%2F')}@${meta.version}`;
  components.push({
    type: 'library',
    'bom-ref': purl,
    name,
    version: meta.version,
    purl,
    ...(meta.dev ? { scope: 'excluded' } : {}),
    ...(meta.resolved ? { externalReferences: [{ type: 'distribution', url: meta.resolved }] } : {}),
  });
}

const contentHash = createHash('sha256');
contentHash.update(JSON.stringify(components));
const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${createHash('sha1').update(`${root.name}@${root.version}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'MINE OS', name: 'generate-sbom.mjs', version: '1.0' }],
    component: { type: 'application', name: root.name, version: root.version, purl: `pkg:npm/${root.name}@${root.version}` },
  },
  components: components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)),
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(sbom, null, 2));
console.log(`SBOM written: ${out}`);
console.log(`Components: ${components.length} (${components.filter((c) => c.scope !== 'excluded').length} runtime, ${components.filter((c) => c.scope === 'excluded').length} dev)`);
