/**
 * Environment-driven API configuration. Nothing site-specific is baked in:
 * deployments set VITE_MINEOS_API_URL (and optionally OIDC issuer/client)
 * at build time — see .env.example. An empty API URL means "not configured"
 * and the Investigations module says so explicitly instead of pretending.
 */
export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  scope: string;
}

export interface ApiConfig {
  /** Base URL of the MINE OS API, e.g. https://api.example.com (no trailing slash needed). Empty = not configured. */
  baseUrl: string;
  timeoutMs: number;
  oidc: OidcClientConfig | null;
}

export function apiConfigFromEnv(env: ImportMetaEnv = import.meta.env, locationOrigin?: string): ApiConfig {
  const baseUrl = (env.VITE_MINEOS_API_URL ?? '').trim().replace(/\/$/, '');
  const timeoutRaw = Number(env.VITE_MINEOS_API_TIMEOUT_MS ?? 15000);
  const issuer = (env.VITE_OIDC_ISSUER ?? '').trim().replace(/\/$/, '');
  const clientId = (env.VITE_OIDC_CLIENT_ID ?? '').trim();
  const origin = locationOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '');
  const oidc: OidcClientConfig | null = issuer && clientId
    ? {
        issuer,
        clientId,
        redirectUri: (env.VITE_OIDC_REDIRECT_URI ?? '').trim() || `${origin}/app/investigations`,
        scope: 'openid profile offline_access',
      }
    : null;
  return {
    baseUrl,
    timeoutMs: Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 15000,
    oidc,
  };
}

export function isApiConfigured(config: ApiConfig): boolean {
  return config.baseUrl.length > 0;
}
