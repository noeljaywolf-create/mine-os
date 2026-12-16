import { ApiClient, type TokenProvider } from './client';
import { apiConfigFromEnv, type ApiConfig } from './config';
import { InvestigationsService } from './investigations';
import { refreshOidcTokens } from './oidc';
import { TokenManager } from './tokenManager';
import { sessionTokenStore, type TokenStore } from './tokenStore';

export * from './config';
export * from './errors';
export * from './client';
export * from './tokenStore';
export * from './tokenManager';
export * from './oidc';
export * from './investigations';

/**
 * Application-wide API wiring (built once from env). Requests obtain tokens
 * through the TokenManager, which coordinates silent refresh (single-flight)
 * before sending and reacts to 401s — UI components never touch tokens
 * directly. Tests construct their own stack with injected fetch instead.
 */
export function createEnvironmentApi(
  config: ApiConfig = apiConfigFromEnv(),
  tokenStore: TokenStore = sessionTokenStore,
): { config: ApiConfig; client: ApiClient; investigations: InvestigationsService; tokenStore: TokenStore; tokenManager: TokenManager } {
  const tokenManager = new TokenManager(tokenStore, {
    refreshFn: config.oidc ? () => refreshOidcTokens(config.oidc!, tokenStore) : null,
  });
  const provider: TokenProvider = {
    getAccessToken: () => tokenManager.ensureAccessToken(),
    onUnauthorized: () => tokenManager.handleUnauthorized(),
  };
  const client = new ApiClient(config, provider);
  tokenManager.start();
  return { config, client, investigations: new InvestigationsService(client), tokenStore, tokenManager };
}

let environmentApi: ReturnType<typeof createEnvironmentApi> | null = null;

export function getEnvironmentApi(): ReturnType<typeof createEnvironmentApi> {
  if (!environmentApi) environmentApi = createEnvironmentApi();
  return environmentApi;
}
