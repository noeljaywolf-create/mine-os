import { createHash, timingSafeEqual } from 'node:crypto';

export type ApiRole = 'viewer' | 'operator' | 'engineer' | 'admin';

export const ROLE_RANK: Record<ApiRole, number> = {
  viewer: 0,
  operator: 1,
  engineer: 2,
  admin: 3,
};

/** An API key record as kept in memory: only the SHA-256 digest of the secret. */
export interface ApiKeyRecord {
  id: string;
  keyHash: string;
  role: ApiRole;
  /** Site ids this key may access. Empty = all sites (admin keys only in production config). */
  sites: string[];
}

export interface Actor {
  id: string;
  role: ApiRole;
  /** Allowed site ids. `null` = all sites (only for explicitly privileged
   *  principals: legacy admin API keys with no site list, admin OIDC tokens,
   *  or the dev fallback). An empty array means NO site access. */
  sites: string[] | null;
  /** True only for the explicit development fallback (no keys configured, non-production). */
  devFallback: boolean;
  /** Authentication method that produced this actor. */
  via?: 'api-key' | 'oidc' | 'dev-fallback';
}

export function hashApiKey(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Parse MINEOS_API_KEYS_JSON: [{ "id", "key", "role", "sites"? }]
 * Secrets are hashed immediately and never retained or logged in plaintext.
 */
export function parseApiKeysEnv(raw: string | undefined): ApiKeyRecord[] {
  if (!raw?.trim()) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('MINEOS_API_KEYS_JSON must be a JSON array');
  return parsed.map((entry, i) => {
    const e = entry as { id?: unknown; key?: unknown; role?: unknown; sites?: unknown };
    if (typeof e.id !== 'string' || !e.id) throw new Error(`MINEOS_API_KEYS_JSON[${i}].id must be a non-empty string`);
    if (typeof e.key !== 'string' || !e.key) throw new Error(`MINEOS_API_KEYS_JSON[${i}].key must be a non-empty string`);
    if (e.role !== 'viewer' && e.role !== 'operator' && e.role !== 'engineer' && e.role !== 'admin') {
      throw new Error(`MINEOS_API_KEYS_JSON[${i}].role must be viewer|operator|engineer|admin`);
    }
    const sites = Array.isArray(e.sites) ? e.sites.filter((s): s is string => typeof s === 'string') : [];
    return { id: e.id, keyHash: hashApiKey(e.key), role: e.role, sites };
  });
}

/**
 * Authenticate a bearer secret against configured key digests.
 * Returns the actor, or null. Digest comparison is constant-time.
 */
export function authenticate(secret: string | undefined, keys: ApiKeyRecord[], production: boolean): Actor | null {
  if (keys.length === 0) {
    // Explicit development fallback only; production startup refuses this state.
    // (When OIDC is configured, app.ts only reaches this fallback after OIDC
    // verification has produced no actor.)
    return production ? null : { id: 'dev', role: 'admin', sites: null, devFallback: true, via: 'dev-fallback' };
  }
  if (!secret) return null;
  const digest = hashApiKey(secret);
  for (const record of keys) {
    if (safeEqualHex(digest, record.keyHash)) {
      // Legacy semantics: an API key with no site list may access all sites.
      // Configure explicit site lists for least-privilege keys.
      return { id: record.id, role: record.role, sites: record.sites.length === 0 ? null : record.sites, devFallback: false, via: 'api-key' };
    }
  }
  return null;
}

export function roleAtLeast(actor: Actor, minimum: ApiRole): boolean {
  return ROLE_RANK[actor.role] >= ROLE_RANK[minimum];
}

export function actorCanAccessSite(actor: Actor, siteId: string): boolean {
  return actor.sites === null || actor.sites.includes(siteId);
}
