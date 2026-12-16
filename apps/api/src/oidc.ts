import { createPublicKey, verify as cryptoVerify, type JsonWebKey } from 'node:crypto';
import type { Actor, ApiRole } from './auth.js';
import { ROLE_RANK } from './auth.js';

/**
 * OIDC bearer-token verification (RS256) against the issuer's JWKS.
 *
 * Configuration (env): OIDC_ISSUER, OIDC_AUDIENCE, optional OIDC_JWKS_URI,
 * OIDC_ROLES_CLAIM (default "roles", dot-paths supported e.g.
 * "realm_access.roles"), OIDC_SITES_CLAIM (default "sites").
 *
 * Role mapping: claim values are split into alphanumeric tokens and matched
 * whole-token, case-insensitively, in rank order (admin > engineer >
 * operator > viewer), so "mineos-operator" and "ROLE_ADMIN" map correctly
 * while "non-admins"/"administrator" do not escalate. A token with no
 * recognisable role is denied. Site access: the sites claim array scopes
 * the actor; admin tokens get all-sites; a token without a sites claim gets
 * NO sites unless allowAllSitesWhenClaimAbsent is set (default false).
 * Discovery: {issuer}/.well-known/openid-configuration -> jwks_uri, cached
 * for 10 minutes. Tests inject `jwks` directly.
 */

export interface OidcConfig {
  issuer: string;
  audience: string;
  jwksUri?: string;
  rolesClaim?: string;
  sitesClaim?: string;
  allowAllSitesWhenClaimAbsent?: boolean;
  /** Test/embedding seam: supply JWKS directly instead of fetching. */
  jwks?: () => Promise<{ keys: unknown[] }>;
  now?: () => number;
}

interface Jwk {
  kty?: string;
  kid?: string;
  alg?: string;
  [key: string]: unknown;
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function claimByPath(claims: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, claims);
}

function toStringArray(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value.length > 0) return [value];
  return null;
}

function mapRole(values: string[]): ApiRole | null {
  // Token-exact matching on word boundaries: split each claim value on
  // non-alphanumerics and match whole tokens only. Substring matching was
  // a privilege-escalation hazard ("non-admins" contains "admin";
  // "administrator" would too). "mineos-operator" → [mineos, operator],
  // "ROLE_ADMIN" → [role, admin] — both still map correctly.
  const tokens = new Set<string>();
  for (const value of values) {
    for (const part of value.toLowerCase().split(/[^a-z0-9]+/)) {
      if (part) tokens.add(part);
    }
  }
  if (tokens.has('admin')) return 'admin';
  if (tokens.has('engineer')) return 'engineer';
  if (tokens.has('operator')) return 'operator';
  if (tokens.has('viewer')) return 'viewer';
  return null;
}

export class OidcVerifier {
  private cachedJwks: Jwk[] | null = null;
  private cachedAtMs = 0;

  constructor(private readonly config: OidcConfig) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): OidcVerifier | null {
    const issuer = env['OIDC_ISSUER'];
    const audience = env['OIDC_AUDIENCE'];
    if (!issuer || !audience) return null;
    return new OidcVerifier({
      issuer: issuer.replace(/\/$/, ''),
      audience,
      jwksUri: env['OIDC_JWKS_URI'] || undefined,
      rolesClaim: env['OIDC_ROLES_CLAIM'] || undefined,
      sitesClaim: env['OIDC_SITES_CLAIM'] || undefined,
      allowAllSitesWhenClaimAbsent: env['OIDC_ALLOW_ALL_SITES'] === 'true',
    });
  }

  get configured(): boolean {
    return Boolean(this.config.issuer && this.config.audience);
  }

  private async loadJwks(forceReload = false): Promise<Jwk[]> {
    if (this.config.jwks) return (await this.config.jwks()).keys as Jwk[];
    const now = this.config.now ? this.config.now() : Date.now();
    if (!forceReload && this.cachedJwks && now - this.cachedAtMs < 10 * 60 * 1000) return this.cachedJwks;
    let jwksUri = this.config.jwksUri;
    if (!jwksUri) {
      const discovery = await fetch(`${this.config.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
      if (!discovery.ok) throw new Error(`OIDC discovery failed (${discovery.status})`);
      const doc = (await discovery.json()) as { jwks_uri?: unknown };
      if (typeof doc.jwks_uri !== 'string') throw new Error('OIDC discovery response has no jwks_uri');
      jwksUri = doc.jwks_uri;
    }
    const res = await fetch(jwksUri, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
    const doc = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(doc.keys)) throw new Error('JWKS response has no keys array');
    this.cachedJwks = doc.keys as Jwk[];
    this.cachedAtMs = now;
    return this.cachedJwks;
  }

  /** Verify a JWT and map it to an Actor, or return null (deny). Never throws. */
  async verify(token: string): Promise<Actor | null> {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
      const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8')) as { alg?: unknown; kid?: unknown };
      if (header.alg !== 'RS256') return null;
      let keys = await this.loadJwks();
      const kid = typeof header.kid === 'string' ? header.kid : undefined;
      let key = kid ? keys.find((k) => k.kid === kid) : keys.find((k) => k.kty === 'RSA');
      if (!key && kid && !this.config.jwks) {
        // Possible key rotation ahead of cache expiry: one forced reload.
        keys = await this.loadJwks(true);
        key = keys.find((k) => k.kid === kid);
      }
      if (!key) return null;
      const publicKey = createPublicKey({ key: key as unknown as JsonWebKey, format: 'jwk' });
      const signed = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
      const signature = base64UrlDecode(signatureB64);
      if (!cryptoVerify('RSA-SHA256', signed, publicKey, signature)) return null;

      const claims = JSON.parse(base64UrlDecode(payloadB64).toString('utf8')) as Record<string, unknown>;
      const nowSec = Math.floor((this.config.now ? this.config.now() : Date.now()) / 1000);
      if (claims['iss'] !== this.config.issuer) return null;
      const aud = claims['aud'];
      const audiences = Array.isArray(aud) ? aud : typeof aud === 'string' ? [aud] : [];
      if (!audiences.includes(this.config.audience)) return null;
      if (typeof claims['exp'] !== 'number' || claims['exp'] <= nowSec) return null;
      if (typeof claims['nbf'] === 'number' && claims['nbf'] > nowSec) return null;
      const sub = claims['sub'];
      if (typeof sub !== 'string' || !sub) return null;

      const roleValues = toStringArray(claimByPath(claims, this.config.rolesClaim ?? 'roles')) ?? [];
      const role = mapRole(roleValues);
      if (!role) return null;

      const sitesValues = toStringArray(claimByPath(claims, this.config.sitesClaim ?? 'sites'));
      let sites: string[] | null;
      if (ROLE_RANK[role] >= ROLE_RANK.admin) sites = null;
      else if (sitesValues) sites = sitesValues;
      else sites = this.config.allowAllSitesWhenClaimAbsent ? null : [];

      return { id: sub, role, sites, devFallback: false, via: 'oidc' };
    } catch {
      return null;
    }
  }
}

export function looksLikeJwt(secret: string | undefined): boolean {
  return !!secret && secret.split('.').length === 3 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(secret);
}
