import { ApiClient, type TokenProvider } from './client';
import { apiConfigFromEnv, type ApiConfig } from './config';
import { InvestigationsService } from './investigations';
import { sessionTokenStore, type TokenStore } from './tokenStore';

export * from './config';
export * from './errors';
export * from './client';
export * from './tokenStore';
export * from './oidc';
export * from './investigations';

/**
 * Application-wide API wiring (built once from env). The token provider
 * reads the session token store and clears it on 401 so the UI can drop
 * into its signed-out / re-login state. Tests construct their own
 * ApiClient/InvestigationsService with injected fetch instead.
 */
export function createEnvironmentApi(
  config: ApiConfig = apiConfigFromEnv(),
  tokenStore: TokenStore = sessionTokenStore,
): { config: ApiConfig; client: ApiClient; investigations: InvestigationsService; tokenStore: TokenStore } {
  const provider: TokenProvider = {
    getAccessToken: () => tokenStore.load()?.accessToken ?? null,
    onUnauthorized: () => tokenStore.clear(),
  };
  const client = new ApiClient(config, provider);
  return { config, client, investigations: new InvestigationsService(client), tokenStore };
}

let environmentApi: ReturnType<typeof createEnvironmentApi> | null = null;

export function getEnvironmentApi(): ReturnType<typeof createEnvironmentApi> {
  if (!environmentApi) environmentApi = createEnvironmentApi();
  return environmentApi;
}
