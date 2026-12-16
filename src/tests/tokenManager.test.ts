import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/errors';
import { TokenManager } from '../api/tokenManager';
import { createSessionTokenStore, type StoredTokens, type TokenStore } from '../api/tokenStore';

function fakeStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  } as Storage;
}

function jwt(expMs: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('TokenManager silent refresh lifecycle', () => {
  let nowMs: number;
  let store: TokenStore;

  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = 1_700_000_000_000;
    store = createSessionTokenStore(fakeStorage());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function tokens(expInMs: number, refreshToken = 'r-1'): StoredTokens {
    return { accessToken: jwt(nowMs + expInMs), refreshToken, expiresAtMs: nowMs + expInMs };
  }

  it('schedules refresh before actual expiry (not a fixed interval) and stores rotation', async () => {
    store.save(tokens(10 * 60_000));
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => tokens(10 * 60_000, 'r-2'));
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs, skewMs: 60_000 });
    manager.start();
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(refreshFn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000); // crosses exp-60s
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(store.load()?.refreshToken).toBe('r-2');
    manager.stop();
  });

  it('single-flight: concurrent ensureAccessToken calls share one refresh', async () => {
    store.save(tokens(-1000)); // already expired
    let resolveRefresh: (t: StoredTokens) => void = () => undefined;
    const refreshFn = vi.fn(() => new Promise<StoredTokens>((resolve) => { resolveRefresh = resolve; }));
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs, skewMs: 60_000 });
    const pending = [manager.ensureAccessToken(), manager.ensureAccessToken(), manager.ensureAccessToken()];
    expect(refreshFn).toHaveBeenCalledTimes(1);
    resolveRefresh(tokens(10 * 60_000, 'r-2'));
    const results = await Promise.all(pending);
    expect(results.every((t) => t === store.load()?.accessToken)).toBe(true);
    expect(refreshFn).toHaveBeenCalledTimes(1);
    manager.stop();
  });

  it('rotation omission retains the previous refresh token', async () => {
    store.save(tokens(-1000, 'r-keep'));
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => ({
      accessToken: jwt(nowMs + 600_000), expiresAtMs: nowMs + 600_000,
    }));
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs });
    const token = await manager.ensureAccessToken();
    expect(token).toBeTruthy();
    expect(store.load()?.refreshToken).toBe('r-keep');
    manager.stop();
  });

  it('revoked refresh token (400) clears the session once with no retry loop', async () => {
    store.save(tokens(10 * 60_000));
    const onSessionExpired = vi.fn();
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => {
      throw new ApiError({ status: 400, code: 'OIDC_TOKEN_FAILED', message: 'invalid_grant', retryable: false });
    });
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs, onSessionExpired });
    manager.start();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(store.load()).toBeNull();
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refreshFn).toHaveBeenCalledTimes(1);
    manager.stop();
  });

  it('network failure retries with bounded backoff, retains tokens, then stops', async () => {
    store.save(tokens(10 * 60_000));
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => {
      throw new ApiError({ status: 0, code: 'NETWORK_ERROR', message: 'offline', retryable: true });
    });
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs, skewMs: 60_000 });
    manager.start();
    await vi.advanceTimersByTimeAsync(9 * 60_000);    // attempt 1
    await vi.advanceTimersByTimeAsync(5_000);          // retry 1
    await vi.advanceTimersByTimeAsync(15_000);         // retry 2
    await vi.advanceTimersByTimeAsync(45_000);         // retry 3
    expect(refreshFn).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(refreshFn).toHaveBeenCalledTimes(4);        // stopped, no loop
    expect(store.load()?.refreshToken).toBe('r-1');    // session retained
    manager.stop();
  });

  it('session restoration: a manager started over stored (expired) tokens refreshes immediately', async () => {
    store.save(tokens(-5000, 'r-restored'));
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => tokens(600_000, 'r-new'));
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs });
    manager.start();
    // start() triggers refresh synchronously via schedule(); flush microtasks.
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(store.load()?.refreshToken).toBe('r-new');
    manager.stop();
  });

  it('opaque credentials never trigger refresh attempts', async () => {
    store.save({ accessToken: 'opaque-api-key' });
    const refreshFn = vi.fn(async () => null);
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs });
    manager.start();
    expect(await manager.ensureAccessToken()).toBe('opaque-api-key');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(refreshFn).not.toHaveBeenCalled();
    manager.stop();
  });

  it('401 handling refreshes once when a refresh token exists', async () => {
    store.save(tokens(600_000));
    const refreshFn = vi.fn(async (): Promise<StoredTokens | null> => tokens(600_000, 'r-2'));
    const manager = new TokenManager(store, { refreshFn, now: () => nowMs });
    manager.handleUnauthorized();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(store.load()?.refreshToken).toBe('r-2');
    manager.stop();
  });
});
