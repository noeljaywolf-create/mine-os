import type { ApiConfig } from './config';
import { ApiError } from './errors';

/**
 * Centralized HTTP client for the MINE OS backend API. UI components never
 * call fetch directly for backend resources — they go through services
 * built on this client (see investigations.ts).
 *
 * Guarantees:
 * - per-request timeout (AbortController), composable with a caller signal;
 * - Authorization + X-Site-Id + Idempotency-Key headers applied centrally;
 * - the API error envelope ({error:{code,message,requestId,details}}) is
 *   always surfaced as a typed ApiError carrying the server requestId;
 * - 401 invokes the token provider's onUnauthorized hook (session clearing);
 * - logging carries method/path/status/requestId only — never tokens/bodies.
 */

export interface TokenProvider {
  /** May be async (silent-refresh coordination happens here, before sending). */
  getAccessToken(): string | null | Promise<string | null>;
  onUnauthorized?(): void | Promise<void>;
}

export interface RequestOptions {
  body?: unknown;
  siteId?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface ErrorEnvelope {
  error?: { code?: unknown; message?: unknown; requestId?: unknown; details?: unknown };
}

export class ApiClient {
  constructor(
    private readonly config: ApiConfig,
    private readonly tokenProvider: TokenProvider,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
  ) {}

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  private url(path: string): string {
    return `${this.config.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  async requestJson(method: string, path: string, options: RequestOptions = {}): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeoutMs);
    const onCallerAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });

    const headers: Record<string, string> = { accept: 'application/json' };
    const token = await this.tokenProvider.getAccessToken();
    if (token) headers['authorization'] = `Bearer ${token}`;
    if (options.siteId) headers['x-site-id'] = options.siteId;
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.body !== undefined) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      // Cancellation/timeout may have fired while awaiting the token
      // (e.g. silent refresh): never send with an already-aborted signal.
      if (controller.signal.aborted) {
        throw new Error('aborted-before-send');
      }
      response = await this.fetchFn(this.url(path), {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ApiError({ status: 0, code: 'ABORTED', message: 'Request cancelled', retryable: false });
      }
      if (timedOut) {
        // The server may still have processed the request (e.g. a create);
        // callers must treat this as an uncertain outcome, not a failure.
        throw new ApiError({ status: 0, code: 'TIMEOUT', message: `Request timed out after ${this.config.timeoutMs}ms — outcome unknown; safe to retry with the same idempotency key`, retryable: true });
      }
      throw new ApiError({ status: 0, code: 'NETWORK_ERROR', message: `Network error reaching API: ${error instanceof Error ? error.message : String(error)}`, retryable: true });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onCallerAbort);
    }

    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }

    if (!response.ok) {
      const envelope = (parsed && typeof parsed === 'object' ? parsed : {}) as ErrorEnvelope;
      const err = envelope.error;
      const code = typeof err?.code === 'string' ? err.code : `HTTP_${response.status}`;
      const message = typeof err?.message === 'string' ? err.message : (response.statusText || `Request failed (${response.status})`);
      const requestId = typeof err?.requestId === 'string' ? err.requestId : (response.headers.get('x-request-id') ?? undefined);
      console.warn(`[api] ${method} ${path} -> ${response.status} ${code}${requestId ? ` (${requestId})` : ''}`);
      if (response.status === 401) {
        // Fire-and-forget with failure swallowed: the 401 ApiError below is
        // what the caller acts on; refresh coordination continues async.
        void Promise.resolve(this.tokenProvider.onUnauthorized?.()).catch(() => undefined);
      }
      throw new ApiError({ status: response.status, code, message, requestId, details: err?.details });
    }

    return parsed;
  }

  get(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.requestJson('GET', path, options);
  }

  post(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.requestJson('POST', path, options);
  }

  patch(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.requestJson('PATCH', path, options);
  }

  delete(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.requestJson('DELETE', path, options);
  }
}
