import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import type { ApiConfig, OidcClientConfig } from '../api/config';
import { ApiError, isApiError } from '../api/errors';
import { InvestigationsService, newIdempotencyKey, type Investigation } from '../api/investigations';
import { beginOidcLogin, codeChallengeS256, completeOidcLogin, logoutOidcRemote } from '../api/oidc';
import {
  createSessionTokenStore,
  isJwtExpired,
  jwtExpiryMs,
  type TokenStore,
} from '../api/tokenStore';

const CONFIG: ApiConfig = { baseUrl: 'http://api.test', timeoutMs: 1000, oidc: null };

function fakeStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  } as Storage;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

const sampleInvestigation: Investigation = {
  id: 'inv-1', siteId: 'site-a', title: 'North sump rising', status: 'created',
  trigger: { kind: 'level-high' }, snapshotId: null, agentIds: ['power'],
  createdBy: 'op-1', version: 1, createdAtMs: 1000, updatedAtMs: 1000, deletedAtMs: null,
};

describe('ApiClient', () => {
  it('sends auth, site and idempotency headers and parses JSON', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const client = new ApiClient(CONFIG, { getAccessToken: () => 'tok-123' }, async (url, init) => {
      seen.push({ url: String(url), init });
      return jsonResponse({ data: [] });
    });
    const out = await client.post('/investigations', { siteId: 'site-a', idempotencyKey: 'k-1', body: { title: 'x' } });
    expect(out).toEqual({ data: [] });
    expect(seen[0]!.url).toBe('http://api.test/investigations');
    const headers = seen[0]!.init!.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer tok-123');
    expect(headers['x-site-id']).toBe('site-a');
    expect(headers['idempotency-key']).toBe('k-1');
  });

  it('surfaces the API error envelope as ApiError with requestId, and fires onUnauthorized on 401', async () => {
    const onUnauthorized = vi.fn();
    const client = new ApiClient(CONFIG, { getAccessToken: () => 'bad', onUnauthorized }, async () =>
      jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid credentials', requestId: 'req-9' } }, 401));
    const err = await client.get('/investigations').catch((e: unknown) => e);
    expect(isApiError(err)).toBe(true);
    expect((err as ApiError).code).toBe('UNAUTHORIZED');
    expect((err as ApiError).requestId).toBe('req-9');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('maps timeouts to a retryable TIMEOUT (uncertain outcome) error', async () => {
    const client = new ApiClient({ ...CONFIG, timeoutMs: 25 }, { getAccessToken: () => null }, (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }));
    const err = await client.get('/investigations').catch((e: unknown) => e);
    expect(isApiError(err)).toBe(true);
    expect((err as ApiError).code).toBe('TIMEOUT');
    expect((err as ApiError).retryable).toBe(true);
  });

  it('maps caller cancellation to ABORTED (not retryable) and network failures to NETWORK_ERROR', async () => {
    const hanging = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
    const client = new ApiClient(CONFIG, { getAccessToken: () => null }, hanging as never);
    const controller = new AbortController();
    const pending = client.get('/investigations', { signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    const aborted = await pending;
    expect((aborted as ApiError).code).toBe('ABORTED');
    expect((aborted as ApiError).retryable).toBe(false);

    const offline = new ApiClient(CONFIG, { getAccessToken: () => null }, async () => { throw new Error('socket reset'); });
    const netErr = await offline.get('/investigations').catch((e: unknown) => e);
    expect((netErr as ApiError).code).toBe('NETWORK_ERROR');
    expect((netErr as ApiError).retryable).toBe(true);
  });
});

describe('InvestigationsService', () => {
  it('lists with status/pagination params and validates the page', async () => {
    const client = new ApiClient(CONFIG, { getAccessToken: () => 't' }, async (url) => {
      expect(String(url)).toContain('status=planning');
      expect(String(url)).toContain('limit=10');
      return jsonResponse({ data: [sampleInvestigation], total: 1, limit: 10, offset: 0 });
    });
    const page = await new InvestigationsService(client).list('site-a', { status: 'planning', limit: 10 });
    expect(page.items[0]!.id).toBe('inv-1');
    expect(page.total).toBe(1);
  });

  it('create sends the idempotency key; a retry with the same key replays (no duplicate)', async () => {
    let created = 0;
    const client = new ApiClient(CONFIG, { getAccessToken: () => 't' }, async (_url, init) => {
      const headers = init!.headers as Record<string, string>;
      expect(headers['idempotency-key']).toBe('key-42');
      created += 1;
      return jsonResponse({ data: sampleInvestigation }, 201);
    });
    const svc = new InvestigationsService(client);
    const key = 'key-42';
    const first = await svc.create('site-a', { title: 'North sump rising', trigger: { kind: 'level-high' } }, key);
    const retry = await svc.create('site-a', { title: 'North sump rising', trigger: { kind: 'level-high' } }, key);
    expect(first.id).toBe(retry.id);
    expect(created).toBe(2); // two HTTP calls, same key: server deduplicates
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey());
  });

  it('transition sends expectedVersion; invalid response payloads fail loudly as INVALID_RESPONSE', async () => {
    const client = new ApiClient(CONFIG, { getAccessToken: () => 't' }, async (_url, init) => {
      expect(JSON.parse(String(init!.body))).toEqual({ status: 'planning', expectedVersion: 3 });
      return jsonResponse({ data: { ...sampleInvestigation, status: 'planning', version: 4 } });
    });
    const moved = await new InvestigationsService(client).transition('site-a', 'inv-1', 'planning', 3);
    expect(moved.version).toBe(4);

    const broken = new ApiClient(CONFIG, { getAccessToken: () => 't' }, async () =>
      jsonResponse({ data: [{ id: 42 }] }));
    const err = await new InvestigationsService(broken).list('site-a').catch((e: unknown) => e);
    expect(isApiError(err)).toBe(true);
    expect((err as ApiError).code).toBe('INVALID_RESPONSE');
  });

  it('propagates 409 VERSION_CONFLICT untouched for the UI conflict workflow', async () => {
    const client = new ApiClient(CONFIG, { getAccessToken: () => 't' }, async () =>
      jsonResponse({ error: { code: 'VERSION_CONFLICT', message: 'Expected version does not match current version 5', requestId: 'r-1' } }, 409));
    const err = await new InvestigationsService(client).transition('site-a', 'inv-1', 'planning', 3).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('VERSION_CONFLICT');
    expect((err as ApiError).status).toBe(409);
  });
});

describe('token store + JWT helpers', () => {
  it('round-trips tokens in session storage and clears them', () => {
    const store = createSessionTokenStore(fakeStorage());
    expect(store.load()).toBeNull();
    store.save({ accessToken: 'abc', expiresAtMs: 123 });
    expect(store.load()).toEqual({ accessToken: 'abc', expiresAtMs: 123 });
    store.clear();
    expect(store.load()).toBeNull();
  });

  it('decodes JWT expiry for UX hints; opaque tokens are never "expired"', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: 2000000000 })).toString('base64url');
    const jwt = `${header}.${payload}.sig`;
    expect(jwtExpiryMs(jwt)).toBe(2000000000 * 1000);
    expect(isJwtExpired(jwt, 1999999999000)).toBe(true);
    expect(isJwtExpired(jwt, 1000)).toBe(false);
    expect(jwtExpiryMs('opaque-api-key')).toBeNull();
    expect(isJwtExpired('opaque-api-key')).toBe(false);
  });
});

describe('OIDC PKCE flow', () => {
  const oidcConfig: OidcClientConfig = {
    issuer: 'https://idp.test', clientId: 'mineos-spa', redirectUri: 'http://localhost:5173/app/investigations', scope: 'openid profile offline_access',
  };

  it('derives the S256 challenge and builds a login redirect with stored verifier/state', async () => {
    const expected = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('verifier-123'))).toString('base64url');
    expect(await codeChallengeS256('verifier-123')).toBe(expected);

    const storage = fakeStorage();
    let assigned = '';
    const fetchFn = async () => jsonResponse({ authorization_endpoint: 'https://idp.test/authorize', token_endpoint: 'https://idp.test/token' });
    await beginOidcLogin(oidcConfig, storage, { fetchFn: fetchFn as never, assign: (url) => { assigned = url; } });
    const url = new URL(assigned);
    expect(url.origin + url.pathname).toBe('https://idp.test/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('client_id')).toBe('mineos-spa');
    const stored = JSON.parse(storage.getItem('mineos.api.pkce') ?? '{}') as { codeVerifier?: string; state?: string };
    expect(stored.codeVerifier).toBeTruthy();
    expect(stored.state).toBe(url.searchParams.get('state'));
    expect(await codeChallengeS256(stored.codeVerifier!)).toBe(url.searchParams.get('code_challenge'));
  });

  it('completes the callback only with matching state and stores tokens', async () => {
    const storage = fakeStorage();
    const tokens: TokenStore = createSessionTokenStore(storage);
    storage.setItem('mineos.api.pkce', JSON.stringify({ codeVerifier: 'v-1', state: 's-1' }));
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: 2000000000 })).toString('base64url');
    const fetchFn = async (url: string) => url.includes('.well-known')
      ? jsonResponse({ authorization_endpoint: 'https://idp.test/authorize', token_endpoint: 'https://idp.test/token' })
      : jsonResponse({ access_token: `${header}.${payload}.sig`, refresh_token: 'refresh-1' });
    const done = await completeOidcLogin(oidcConfig, 'http://localhost:5173/app/investigations?code=abc&state=s-1', storage, tokens, { fetchFn: fetchFn as never });
    expect(done?.refreshToken).toBe('refresh-1');
    expect(tokens.load()?.accessToken).toBe(`${header}.${payload}.sig`);

    storage.setItem('mineos.api.pkce', JSON.stringify({ codeVerifier: 'v-1', state: 's-1' }));
    const err = await completeOidcLogin(oidcConfig, 'http://localhost:5173/app/investigations?code=abc&state=WRONG', storage, tokens, { fetchFn: fetchFn as never })
      .catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('OIDC_STATE_MISMATCH');
  });

  it('binds the login with a nonce and rejects an id_token whose nonce differs', async () => {
    const storage = fakeStorage();
    let assigned = '';
    const discovery = async () => jsonResponse({ authorization_endpoint: 'https://idp.test/authorize', token_endpoint: 'https://idp.test/token' });
    await beginOidcLogin(oidcConfig, storage, { fetchFn: discovery as never, assign: (url) => { assigned = url; } });
    const authUrl = new URL(assigned);
    const stored = JSON.parse(storage.getItem('mineos.api.pkce') ?? '{}') as { nonce?: string };
    expect(stored.nonce).toBeTruthy();
    expect(authUrl.searchParams.get('nonce')).toBe(stored.nonce);

    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const idPayload = (nonce: string) => Buffer.from(JSON.stringify({ sub: 'u-1', nonce, exp: 2000000000 })).toString('base64url');
    const tokenFetch = (nonce: string) => async (url: string) => url.includes('.well-known')
      ? jsonResponse({ authorization_endpoint: 'https://idp.test/authorize', token_endpoint: 'https://idp.test/token' })
      : jsonResponse({ access_token: `${header}.${idPayload(nonce)}.sig`, id_token: `${header}.${idPayload(nonce)}.sig`, refresh_token: 'r-9' });

    const tokens: TokenStore = createSessionTokenStore(storage);
    storage.setItem('mineos.api.pkce', JSON.stringify({ codeVerifier: 'v', state: 's', nonce: 'expected-nonce' }));
    const err = await completeOidcLogin(oidcConfig, 'http://localhost:5173/app/investigations?code=c&state=s', storage, tokens, { fetchFn: tokenFetch('wrong-nonce') as never })
      .catch((e: unknown) => e);
    expect((err as ApiError).code).toBe('OIDC_NONCE_MISMATCH');
    expect(tokens.load()).toBeNull();

    storage.setItem('mineos.api.pkce', JSON.stringify({ codeVerifier: 'v', state: 's', nonce: 'expected-nonce' }));
    const done = await completeOidcLogin(oidcConfig, 'http://localhost:5173/app/investigations?code=c&state=s', storage, tokens, { fetchFn: tokenFetch('expected-nonce') as never });
    expect(done?.refreshToken).toBe('r-9');
    expect(done?.idToken).toBeTruthy();
  });

  it('remote logout clears local credentials before redirecting to end-session', async () => {
    const storage = fakeStorage();
    const tokens = createSessionTokenStore(storage);
    tokens.save({ accessToken: 'a-1', refreshToken: 'r-1', idToken: 'id-hint-1' });
    let assignedUrl = '';
    let clearedAtAssign = false;
    const fetchFn = async () => jsonResponse({ end_session_endpoint: 'https://idp.test/logout' });
    const redirected = await logoutOidcRemote(oidcConfig, tokens, storage, {
      fetchFn: fetchFn as never,
      assign: (url) => { assignedUrl = url; clearedAtAssign = tokens.load() === null; },
    });
    expect(redirected).toBe(true);
    expect(clearedAtAssign).toBe(true);
    const url = new URL(assignedUrl);
    expect(url.origin + url.pathname).toBe('https://idp.test/logout');
    expect(url.searchParams.get('id_token_hint')).toBe('id-hint-1');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(oidcConfig.redirectUri);
    expect(tokens.load()).toBeNull();
  });
});
