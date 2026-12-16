/**
 * TLS certificate drill for the OIDC verifier (runs a real HTTPS server).
 *
 *   npx tsx scripts/tls-cert-drill.ts --cert <cert.pem> --key <key.pem> --expect accept|deny [--label text]
 *
 * Serves discovery + JWKS over HTTPS with the given certificate, signs a token
 * with the same key, and checks whether OidcVerifier accepts it. Trust is
 * controlled by NODE_EXTRA_CA_CERTS at process start (never disabled).
 * Exit code 0 when the observed outcome matches --expect, 1 otherwise.
 */
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';
import { OidcVerifier } from '../apps/api/src/oidc.js';

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const certPath = arg('cert');
const keyPath = arg('key');
const expect = arg('expect', 'deny') as 'accept' | 'deny';
const label = arg('label', 'tls drill');
if (!certPath || !keyPath) {
  console.error('Usage: tsx scripts/tls-cert-drill.ts --cert cert.pem --key key.pem --expect accept|deny');
  process.exit(2);
}

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'drill-key', alg: 'RS256', use: 'sig' };
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

const server = createServer({ cert: readFileSync(certPath), key: readFileSync(keyPath) }, (req, res) => {
  const origin = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
  res.setHeader('content-type', 'application/json');
  if (req.url?.startsWith('/.well-known/openid-configuration')) {
    res.end(JSON.stringify({ issuer: origin, jwks_uri: `${origin}/jwks` }));
  } else if (req.url === '/jwks') {
    res.end(JSON.stringify({ keys: [jwk] }));
  } else {
    res.statusCode = 404;
    res.end('{}');
  }
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
const header = b64({ alg: 'RS256', typ: 'JWT', kid: 'drill-key' });
const payload = b64({ iss: origin, aud: 'drill', sub: 'drill-user', exp: Math.floor(Date.now() / 1000) + 300, roles: ['viewer'] });
const token = `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`;

const verifier = new OidcVerifier({ issuer: origin, audience: 'drill' });
const actor = await verifier.verify(token);
server.close();

const observed = actor ? 'accept' : 'deny';
const ok = observed === expect;
console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: expected=${expect} observed=${observed} (actor=${actor?.id ?? 'none'})`);
process.exit(ok ? 0 : 1);
