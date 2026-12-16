import type { OidcClientConfig } from './config';
import { ApiError } from './errors';
import {
  clearPkceSession,
  decodeJwtPayload,
  jwtExpiryMs,
  loadPkceSession,
  savePkceSession,
  type StoredTokens,
  type TokenStore,
} from './tokenStore';

/**
 * OIDC Authorization Code + PKCE flow for the browser (public client — no
 * client secret ever ships in frontend code). Discovery document supplies
 * authorization/token endpoints; the server verifies every JWT (RS256)
 * — this module only acquires and stores tokens, and tracks expiry for UX.
 */

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface DiscoveryDocument {
  authorization_endpoint?: unknown;
  token_endpoint?: unknown;
  end_session_endpoint?: unknown;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  expires_in?: unknown;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier(): string {
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export function generateState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function fetchDiscovery(issuer: string, fetchFn: FetchLike): Promise<{ authorizationEndpoint: string; tokenEndpoint: string }> {
  const res = await fetchFn(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (!res.ok) throw new ApiError({ status: res.status, code: 'OIDC_DISCOVERY_FAILED', message: `OIDC discovery failed (${res.status})`, retryable: true });
  const doc = (await res.json()) as DiscoveryDocument;
  if (typeof doc.authorization_endpoint !== 'string' || typeof doc.token_endpoint !== 'string') {
    throw new ApiError({ status: 0, code: 'OIDC_DISCOVERY_INVALID', message: 'OIDC discovery document missing endpoints', retryable: false });
  }
  return { authorizationEndpoint: doc.authorization_endpoint, tokenEndpoint: doc.token_endpoint };
}

/** Build the authorization URL, persist the PKCE session, and redirect the browser. */
export async function beginOidcLogin(
  config: OidcClientConfig,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  deps: { fetchFn?: FetchLike; assign?: (url: string) => void } = {},
): Promise<void> {
  const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const { authorizationEndpoint } = await fetchDiscovery(config.issuer, fetchFn);
  const codeVerifier = generateCodeVerifier();
  const state = generateState();
  const nonce = generateState();
  const challenge = await codeChallengeS256(codeVerifier);
  savePkceSession(storage, { codeVerifier, state, nonce });
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scope,
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const url = `${authorizationEndpoint}?${params.toString()}`;
  if (deps.assign) deps.assign(url);
  else window.location.assign(url);
}

async function postTokenRequest(
  tokenEndpoint: string,
  form: Record<string, string>,
  fetchFn: FetchLike,
): Promise<StoredTokens> {
  const res = await fetchFn(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  if (!res.ok) {
    throw new ApiError({ status: res.status, code: 'OIDC_TOKEN_FAILED', message: `Token request failed (${res.status})`, retryable: res.status >= 500 });
  }
  const body = (await res.json()) as TokenResponse;
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new ApiError({ status: 0, code: 'OIDC_TOKEN_INVALID', message: 'Token response missing access_token', retryable: false });
  }
  const jwtExp = jwtExpiryMs(body.access_token);
  const expiresAtMs = jwtExp ?? (typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined);
  return {
    accessToken: body.access_token,
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { idToken: body.id_token } : {}),
    ...(expiresAtMs ? { expiresAtMs } : {}),
  };
}

/**
 * Complete the login from the redirect URL (…?code=…&state=…). Returns the
 * stored tokens on success, null when the URL carries no code (not a
 * callback), and throws ApiError on state mismatch / exchange failure.
 */
export async function completeOidcLogin(
  config: OidcClientConfig,
  callbackUrl: string,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  tokenStore: TokenStore,
  deps: { fetchFn?: FetchLike } = {},
): Promise<StoredTokens | null> {
  const url = new URL(callbackUrl, 'http://localhost');
  const code = url.searchParams.get('code');
  if (!code) return null;
  const session = loadPkceSession(storage);
  const state = url.searchParams.get('state');
  if (!session || !state || state !== session.state) {
    clearPkceSession(storage);
    throw new ApiError({ status: 0, code: 'OIDC_STATE_MISMATCH', message: 'OIDC callback state mismatch — login aborted', retryable: false });
  }
  const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const { tokenEndpoint } = await fetchDiscovery(config.issuer, fetchFn);
  const tokens = await postTokenRequest(tokenEndpoint, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    code_verifier: session.codeVerifier,
  }, fetchFn);
  // Nonce binding: when the provider returns an id_token, its nonce claim
  // must echo the value sent in the authorization request. (Decoding only —
  // signature verification of id_tokens is the resource server's job in this
  // architecture; the API verifies access tokens on every request.)
  if (tokens.idToken && session.nonce) {
    const claims = decodeJwtPayload(tokens.idToken);
    if (claims?.['nonce'] !== session.nonce) {
      clearPkceSession(storage);
      throw new ApiError({ status: 0, code: 'OIDC_NONCE_MISMATCH', message: 'OIDC id_token nonce mismatch — login aborted', retryable: false });
    }
  }
  clearPkceSession(storage);
  tokenStore.save(tokens);
  return tokens;
}

/** Exchange a refresh token for a fresh access token. Returns null when no refresh token exists. */
export async function refreshOidcTokens(
  config: OidcClientConfig,
  tokenStore: TokenStore,
  deps: { fetchFn?: FetchLike } = {},
): Promise<StoredTokens | null> {
  const current = tokenStore.load();
  if (!current?.refreshToken) return null;
  const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const { tokenEndpoint } = await fetchDiscovery(config.issuer, fetchFn);
  const tokens = await postTokenRequest(tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: current.refreshToken,
    client_id: config.clientId,
  }, fetchFn);
  if (!tokens.refreshToken) tokens.refreshToken = current.refreshToken;
  if (!tokens.idToken && current.idToken) tokens.idToken = current.idToken;
  tokenStore.save(tokens);
  return tokens;
}

export function logoutOidc(tokenStore: TokenStore, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null): void {
  tokenStore.clear();
  clearPkceSession(storage);
}

/**
 * Full logout: clear local credentials FIRST (so no request can race the
 * redirect with a live token), then redirect to the IdP end-session
 * endpoint when one is advertised, with id_token_hint + post_logout URI.
 * Falls back to a purely local logout when discovery/endpoint is absent.
 */
export async function logoutOidcRemote(
  config: OidcClientConfig,
  tokenStore: TokenStore,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  deps: { fetchFn?: FetchLike; assign?: (url: string) => void } = {},
): Promise<boolean> {
  const idTokenHint = tokenStore.load()?.idToken;
  logoutOidc(tokenStore, storage);
  try {
    const fetchFn = deps.fetchFn ?? ((input, init) => fetch(input, init));
    const res = await fetchFn(`${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
    if (!res.ok) return false;
    const doc = (await res.json()) as DiscoveryDocument;
    if (typeof doc.end_session_endpoint !== 'string') return false;
    const params = new URLSearchParams({ post_logout_redirect_uri: config.redirectUri });
    if (idTokenHint) params.set('id_token_hint', idTokenHint);
    const url = `${doc.end_session_endpoint}?${params.toString()}`;
    if (deps.assign) deps.assign(url);
    else window.location.assign(url);
    return true;
  } catch {
    return false;
  }
}
