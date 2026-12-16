# MINE OS — Authentication & Site Discovery

_Status key: **Implemented+tested** = automated tests executed ·
**Implemented** = code complete, covered indirectly ·
**Unverified** = needs a deployed IdP/environment; no claim made._

## 1. Token lifecycle (implemented+tested)

`TokenManager` (`src/api/tokenManager.ts`) owns the browser session:

- **Scheduling from real expiry**: refresh fires at `exp − 60s` (skew),
  derived from the JWT `exp` claim or stored `expiresAtMs` — never a fixed
  interval. Opaque API-key credentials never schedule refreshes.
- **Single-flight**: timer, `ensureAccessToken()`, and 401 handling all
  share one in-flight refresh promise; concurrent requests coordinate on it
  instead of issuing parallel token requests.
- **Rotation-safe**: the newest refresh token is stored; a response without
  a replacement retains the current token.
- **Revoked/invalid refresh** (token endpoint 400/401, e.g. `invalid_grant`):
  session cleared fail-closed, one expiry notification, scheduler stops —
  no retry loop.
- **Network failure**: bounded backoff 5s → 15s → 45s (3 retries), then
  refresh pauses; stored tokens are retained so a transient outage doesn't
  destroy a restorable session. Restart/manual sign-in re-arms.
- **Restoration**: `start()` re-derives scheduling from sessionStorage, so
  a browser refresh mid-session resumes lifecycle (expired token → immediate
  coordinated refresh).
- Tokens live in **sessionStorage only** (tab-scoped), never logged
  (client logs method/path/status/requestId only), never exported.

## 2. OIDC integration (implemented; vendor round-trip **unverified**)

Flow: Authorization Code + PKCE (S256) → code exchange → access token
(+ refresh/id tokens) → API requests with `Authorization: Bearer`.
The SPA is a **public client**: no client secret exists in frontend code.

### Exact IdP configuration required
Register an application/client in your IdP (Keycloak, Microsoft Entra ID,
Auth0, Okta, …) with:

| Setting | Value |
|---|---|
| Client type | Public (no secret) |
| Grant types | `authorization_code`, `refresh_token` |
| Response type | `code` |
| Redirect URIs | `https://<your-origin>/app/investigations` (exact match; must equal `VITE_OIDC_REDIRECT_URI`) |
| Post-logout redirect URI | same as above |
| Scopes | `openid profile offline_access` |
| PKCE | required, S256 |
| Token lifetimes | access token ≤ 15 min recommended; refresh-token rotation **on** with reuse detection if available |
| Signing | RS256 via JWKS (discovery document must publish `jwks_uri`, `authorization_endpoint`, `token_endpoint`, `end_session_endpoint`) |

### Claims the API requires (`apps/api/src/oidc.ts`)
Standard: `iss` (exact issuer match), `aud` (must include `OIDC_AUDIENCE`,
set the API identifier as audience), `exp`, optional `nbf`, `sub`.
Plus two custom claims (configurable names via `OIDC_ROLES_CLAIM` /
`OIDC_SITES_CLAIM`; dot-paths like `realm_access.roles` supported):

- **Roles claim** (default `roles`): string or array. Mapping is
  **whole-token, case-insensitive**, rank `admin > engineer > operator >
  viewer` (`mineos-operator` → operator; `ROLE_ADMIN` → admin;
  `non-admins`/`administrator` → **no role, denied** — fixed in this pass).
  Tokens with no recognisable role are rejected.
- **Sites claim** (default `sites`): array of site ids the user may access.
  Admin-role tokens receive all-sites. No sites claim → **no site access**
  (unless server env `OIDC_ALLOW_ALL_SITES=true` — not recommended).

### Frontend protections
- Random `state` per login, verified on callback; mismatch aborts.
- Random `nonce` per login; when the provider returns an `id_token`, its
  nonce claim must echo it or login aborts storing nothing.
- PKCE verifier/state/nonce are single-use and cleared after callback.
- Logout: manager stopped, local credentials cleared **first**, then
  redirect to the IdP `end_session_endpoint` with `id_token_hint` and
  `post_logout_redirect_uri` (falls back to local-only logout).
- Expiry handling is UX-only in the browser; the API verifies signature,
  issuer, audience and expiry on every request. The frontend is never the
  authorization boundary.

### Environment variables
Frontend build: `VITE_OIDC_ISSUER`, `VITE_OIDC_CLIENT_ID`,
`VITE_OIDC_REDIRECT_URI` (see root `.env.example`).
API: `OIDC_ISSUER`, `OIDC_AUDIENCE`, optional `OIDC_JWKS_URI`,
`OIDC_ROLES_CLAIM`, `OIDC_SITES_CLAIM`, `OIDC_ALLOW_ALL_SITES`
(see `apps/api/.env.example`).

## 3. Site discovery (implemented+tested)

`GET /sites` (viewer role or above) returns exactly the sites the
authenticated principal may access, enforced server-side from the same
allowlist used for `X-Site-Id` checks:

- allowlisted principal → only those sites (including allowed-but-not-yet-
  provisioned ids, `name = id`);
- all-sites principal (admin) → every provisioned site;
- no sites → `200` with an empty list. Unauthenticated → `401`.

The Investigations module populates its site selector from this endpoint
and falls back to manual entry only when discovery is unavailable.
Cross-site data access remains denied per-request regardless of discovery.

## 4. Security review (this pass)

| Area | Finding / mitigation |
|---|---|
| Token leakage | Tokens never logged (method/path/status/requestId only), never exported (exports redact gateway credentials), sessionStorage-only. **Residual:** any XSS in the SPA can read sessionStorage — inherent to SPA token auth; mitigated by short access-token lifetimes, rotation, and the CSP recommendation below. |
| CSRF | Not applicable by design: auth is an `Authorization` header (no cookies), CORS is an explicit allowlist with no credentials mode. |
| XSS exposure | No new HTML injection surfaces; React escaping throughout. **Recommend** proxy-set `Content-Security-Policy`, `X-Content-Type-Options`, HSTS in deployment (documented, not set in-app to avoid breaking dev tooling). |
| Refresh-token replay | Single-flight refresh prevents self-inflicted parallel reuse; rotation + reuse detection is an IdP setting (required in §2 table). Tokens are single-stored (newest wins). |
| Session fixation | Fresh random `state`+`nonce`+verifier per login; callback without matching state is rejected; PKCE session cleared on use/failure. |
| Improper logout | Manager timers stopped, credentials cleared before IdP redirect; sign-out also stops scheduled refresh so nothing resurrects the session. |
| Privilege escalation | **Fixed:** role mapping substring → whole-token (see §2). Backend role ranks + site allowlist enforced on every endpoint; browser role logic is presentation only. |
| Cross-site bypass | `/sites` filtered server-side; `X-Site-Id` checked against the principal allowlist on every data endpoint (unchanged). |
| Error handling | Invalid/revoked refresh fails closed (cleared + notified, no loop); network errors retain session with bounded retries; 401 from API clears via coordinator. Errors shown to operators never include token material. |

## 5. Verification matrix (honest)

| Capability | Status | Evidence |
|---|---|---|
| Silent refresh scheduling / single-flight / rotation / retention | Implemented+tested | `tokenManager.test.ts` (8 tests, fake timers) |
| Revoked refresh → fail-closed, no loop | Implemented+tested | TokenManager test (400 `invalid_grant`) |
| Network failure bounded retries, session retained | Implemented+tested | TokenManager test (5s/15s/45s, stops) |
| Session restoration after reload | Implemented+tested | TokenManager restoration test |
| State + nonce validation, PKCE exchange | Implemented+tested (mocked token endpoint) | `apiLayer.test.ts` OIDC suite |
| Backend JWKS signature + iss/aud/exp verification | Implemented+tested | `enterprise.test.ts`: real RSA tokens + local **HTTP** discovery/JWKS stand-in |
| Real vendor IdP round-trip (Keycloak/Entra/Auth0…) | **Unverified** | Requires a deployed IdP per §2 configuration; no claim made |
| Remote logout redirect | Implemented+tested (mocked discovery) | `apiLayer.test.ts` logout test |
| `/sites` principal scoping | Implemented+tested | API tests + E2E checks vs real Postgres |
| Site selector in UI | Implemented+tested | `investigationsUi.test.tsx` (discovery-backed) |

## 6. Known limitations

- `id_token` signature is not verified in the browser (by design — the API
  verifies access tokens per request); nonce binding still prevents
  token-substitution mix-ups at login.
- If a provider issues no `id_token`, nonce validation is skipped (access
  token + state + PKCE still bind the flow).
- Refresh scheduling pauses permanently after bounded network retries until
  restart/sign-in (by design, prevents loops); the stored session survives.
- Device/control authorization server-side at commissioned gateways remains
  per-site commissioning work (unchanged from earlier passes).
