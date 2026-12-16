import { ApiError } from './errors';
import { jwtExpiryMs, type StoredTokens, type TokenStore } from './tokenStore';

/**
 * Complete browser token lifecycle.
 *
 * - Schedules refresh from the token's ACTUAL expiry (minus skew), never a
 *   fixed interval; opaque tokens (API keys) never trigger scheduling.
 * - Single-flight: concurrent ensureAccessToken()/timer/401 callers share
 *   one in-flight refresh — pending requests coordinate on the same promise
 *   instead of racing redundant token requests.
 * - Rotation-safe: the newest refresh token wins; a refresh response that
 *   omits a refresh token retains the current one.
 * - Revoked/invalid refresh (HTTP 400/401 from the token endpoint) ends the
 *   session locally: store cleared, one expiry notification, no retry loop.
 * - Network failures retry with bounded backoff (default 5s/15s/45s, then
 *   stops until restart/manual action) and RETAIN the stored tokens —
 *   a transient outage must not destroy a restorable session.
 * - Restoration: start() re-derives scheduling from whatever is in the
 *   store (survives browser refresh / app remount within the session).
 *
 * The manager never logs token material. Verification of every token still
 * happens server-side on each request.
 */
export interface TokenManagerOptions {
  /** Performs the refresh grant against the IdP and returns fresh tokens (see refreshOidcTokens). Null disables silent refresh. */
  refreshFn: (() => Promise<StoredTokens | null>) | null;
  /** Refresh this many ms before expiry. Default 60_000. */
  skewMs?: number;
  /** Bounded retries after a network-failure refresh. Default 3. */
  maxNetworkRetries?: number;
  /** Backoff schedule (ms) indexed by attempt. Default [5s, 15s, 45s]. */
  retryBackoffMs?: number[];
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onSessionExpired?: () => void;
  onTokensChanged?: () => void;
}

export class TokenManager {
  private timer: unknown = null;
  private refreshInFlight: Promise<string | null> | null = null;
  private networkAttempts = 0;
  private refreshDisabledUntilMs = 0;
  private stopped = false;
  private readonly skewMs: number;
  private readonly maxNetworkRetries: number;
  private readonly retryBackoffMs: number[];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(
    private readonly store: TokenStore,
    private readonly options: TokenManagerOptions,
  ) {
    this.skewMs = options.skewMs ?? 60_000;
    this.maxNetworkRetries = options.maxNetworkRetries ?? 3;
    this.retryBackoffMs = options.retryBackoffMs ?? [5_000, 15_000, 45_000];
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** (Re)derive scheduling from stored tokens. Safe to call on app start and after sign-in. */
  start(): void {
    this.stopped = false;
    this.networkAttempts = 0;
    this.refreshDisabledUntilMs = 0;
    this.schedule();
  }

  /** Re-attach after credentials change underneath us (manual token entry, fresh login). */
  attach(): void {
    this.start();
  }

  stop(): void {
    this.stopped = true;
    this.clearSchedule();
  }

  private expiryOf(tokens: StoredTokens): number | null {
    return tokens.expiresAtMs ?? jwtExpiryMs(tokens.accessToken);
  }

  private schedule(): void {
    this.clearSchedule();
    if (this.stopped || !this.options.refreshFn) return;
    const tokens = this.store.load();
    if (!tokens?.refreshToken) return;
    const exp = this.expiryOf(tokens);
    if (exp == null) return; // opaque credential: nothing to schedule
    const delay = exp - this.skewMs - this.now();
    if (delay <= 0) {
      void this.refreshNow();
      return;
    }
    this.timer = this.setTimer(() => { void this.refreshNow(); }, delay);
  }

  private scheduleRetry(): void {
    this.clearSchedule();
    if (this.stopped) return;
    const backoff = this.retryBackoffMs[Math.min(this.networkAttempts - 1, this.retryBackoffMs.length - 1)] ?? 45_000;
    this.timer = this.setTimer(() => { void this.refreshNow(); }, backoff);
  }

  private clearSchedule(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  /**
   * Return a usable access token, refreshing first when the current one is
   * expired/expiring and a refresh token exists. Concurrent callers share
   * the single in-flight refresh.
   */
  async ensureAccessToken(): Promise<string | null> {
    const tokens = this.store.load();
    if (!tokens) return null;
    const exp = this.expiryOf(tokens);
    if (exp == null || exp > this.now() + this.skewMs) return tokens.accessToken;
    if (!this.options.refreshFn || !tokens.refreshToken) return tokens.accessToken;
    if (this.now() < this.refreshDisabledUntilMs) return null;
    const refreshed = await this.refreshNow();
    return refreshed ?? this.store.load()?.accessToken ?? null;
  }

  /** Called by the API client on any 401: try one coordinated refresh; expire the session if that is impossible. */
  handleUnauthorized(): void {
    const tokens = this.store.load();
    if (!tokens) return;
    if (this.options.refreshFn && tokens.refreshToken) {
      void this.refreshNow();
    } else {
      this.expireSession();
    }
  }

  /** Single-flight refresh entry point (also used by the timer). */
  refreshNow(): Promise<string | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.doRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private expireSession(): void {
    this.clearSchedule();
    this.store.clear();
    this.options.onSessionExpired?.();
  }

  private async doRefresh(): Promise<string | null> {
    const refreshFn = this.options.refreshFn;
    if (!refreshFn) return null;
    const current = this.store.load();
    if (!current?.refreshToken) return current?.accessToken ?? null;
    try {
      const next = await refreshFn();
      if (!next) {
        // Refresh grant unavailable (e.g. signed out elsewhere): end session
        // only when we actually hold a refresh token that is now useless.
        this.expireSession();
        return null;
      }
      this.networkAttempts = 0;
      this.refreshDisabledUntilMs = 0;
      const merged: StoredTokens = {
        accessToken: next.accessToken,
        // Rotation: newest refresh token wins; omission retains the old one.
        refreshToken: next.refreshToken ?? current.refreshToken,
        expiresAtMs: next.expiresAtMs ?? jwtExpiryMs(next.accessToken) ?? undefined,
        ...(next.idToken ?? current.idToken ? { idToken: next.idToken ?? current.idToken } : {}),
      };
      this.store.save(merged);
      this.options.onTokensChanged?.();
      this.schedule();
      return merged.accessToken;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 401)) {
        // Revoked / invalid / reused refresh token: fail closed, no loop.
        this.expireSession();
        return null;
      }
      // Transient (network/5xx): bounded backoff, tokens retained.
      this.networkAttempts += 1;
      if (this.networkAttempts <= this.maxNetworkRetries) {
        this.scheduleRetry();
      } else {
        this.refreshDisabledUntilMs = this.now() + 5 * 60_000;
        this.clearSchedule();
      }
      return null;
    }
  }
}
