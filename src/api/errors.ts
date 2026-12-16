/**
 * Single structured error type for every backend call. UI code branches on
 * `code` (stable, from the API error envelope) — never on message text.
 * `requestId` ties a failure to server logs/audit entries.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly details?: unknown;
  /** Safe to retry the identical request (network/timeout/429/5xx). */
  readonly retryable: boolean;

  constructor(init: { status: number; code: string; message: string; requestId?: string; details?: unknown; retryable?: boolean }) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.details = init.details;
    this.retryable = init.retryable ?? (init.status === 0 || init.status === 429 || init.status >= 500);
  }

  static invalidResponse(message: string): ApiError {
    return new ApiError({ status: 0, code: 'INVALID_RESPONSE', message, retryable: false });
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/** Human-readable summary safe to show an operator (never includes tokens/secrets). */
export function describeApiError(error: unknown): string {
  if (isApiError(error)) {
    const request = error.requestId ? ` (request ${error.requestId})` : '';
    return `${error.message}${request}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
