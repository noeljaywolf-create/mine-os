/**
 * Browser-side credential storage for backend API access.
 *
 * Tokens live in sessionStorage only (cleared when the tab closes) — never
 * localStorage, never in exports. This store holds either an OIDC access
 * token (+ refresh token) from the PKCE flow, or a manually pasted
 * machine-credential bearer token for API-key deployments.
 *
 * SECURITY BOUNDARY: JWT payload decoding here is a UX hint only (expiry
 * display, early re-login prompts). Signature/claims verification happens
 * exclusively on the server; the client is never the authority.
 */
export interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms at which the access token expires, when known. */
  expiresAtMs?: number;
  /** Last id_token, retained only as an end-session hint for logout redirects. */
  idToken?: string;
}

const TOKENS_KEY = 'mineos.api.tokens';
const PKCE_KEY = 'mineos.api.pkce';

export interface TokenStore {
  load(): StoredTokens | null;
  save(tokens: StoredTokens): void;
  clear(): void;
}

export function createSessionTokenStore(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = typeof sessionStorage !== 'undefined' ? sessionStorage : null): TokenStore {
  return {
    load() {
      if (!storage) return null;
      try {
        const raw = storage.getItem(TOKENS_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as StoredTokens;
        return typeof parsed.accessToken === 'string' && parsed.accessToken ? parsed : null;
      } catch {
        return null;
      }
    },
    save(tokens) {
      if (!storage) return;
      try { storage.setItem(TOKENS_KEY, JSON.stringify(tokens)); } catch { /* private mode: stay signed-out */ }
    },
    clear() {
      if (!storage) return;
      try { storage.removeItem(TOKENS_KEY); } catch { /* ignore */ }
    },
  };
}

export const sessionTokenStore: TokenStore = createSessionTokenStore();

/** Decode (without verifying) a JWT payload. Returns null for non-JWT tokens (e.g. API keys). */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    const parsed: unknown = JSON.parse(atob(padded));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Expiry (epoch ms) from a JWT `exp` claim, when present. */
export function jwtExpiryMs(token: string): number | null {
  const claims = decodeJwtPayload(token);
  const exp = claims?.['exp'];
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
}

/** True when the token is a JWT whose exp is in the past (or within `skewMs`). Opaque tokens never read as expired here. */
export function isJwtExpired(token: string, nowMs: number = Date.now(), skewMs = 30000): boolean {
  const exp = jwtExpiryMs(token);
  return exp != null && exp <= nowMs + skewMs;
}

export interface PkceSession {
  codeVerifier: string;
  state: string;
  nonce?: string;
}

export function savePkceSession(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null, session: PkceSession): void {
  if (!storage) return;
  try { storage.setItem(PKCE_KEY, JSON.stringify(session)); } catch { /* ignore */ }
}

export function loadPkceSession(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null): PkceSession | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PKCE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PkceSession;
    return typeof parsed.codeVerifier === 'string' && typeof parsed.state === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function clearPkceSession(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null): void {
  if (!storage) return;
  try { storage.removeItem(PKCE_KEY); } catch { /* ignore */ }
}
