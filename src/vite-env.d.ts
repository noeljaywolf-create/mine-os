/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_MINEOS_API_URL?: string;
  readonly VITE_MINEOS_API_TIMEOUT_MS?: string;
  readonly VITE_OIDC_ISSUER?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
  readonly VITE_OIDC_REDIRECT_URI?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
