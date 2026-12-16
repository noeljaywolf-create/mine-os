# MINE OS — Production Deployment Guide

_Applies to: `@mine-os/api` (Fastify + PostgreSQL) and the SPA build.
Status: verified locally (build, tests, E2E, DR drill). Deployment steps that
require real infrastructure (TLS, IdP, Temporal cluster) are marked
**[requires environment]** and have not been executed here._

## 1. Topology

| Component | Requirement | Notes |
|---|---|---|
| API | Node 22, 1+ instances | Stateless; any number behind a load balancer. Shared state lives in Postgres. |
| PostgreSQL | 14+ (16 tested), TLS-reachable | Source of truth: investigations, audit, idempotency, rate windows, workflow outbox. |
| Reverse proxy | nginx/ALB/ingress | Terminates TLS, enforces HSTS, serves the SPA static build and proxies `/api`. |
| IdP | OIDC provider | Public PKCE client for the SPA (+ optional machine API keys). See `AUTHENTICATION.md` §2. |
| Temporal | Optional | Only if investigations should execute workflows; the API relays starts durably. |
| Gateway | Per site, optional | Read `/control` device gateway for read & control mode. |

Single-host starter: `docker compose up` (see `docker-compose.yml`).
Do not treat Compose as an HA architecture: it is one host with no failover.
HA needs managed Postgres (or replicated cluster), 2+ API instances behind a
load balancer, and a shared TLS terminator. Kubernetes is only justified once
you actually need multi-node scheduling/failover; nothing in this repo requires it.

## 2. Configuration

API (see `apps/api/.env.example` for full descriptions):

| Variable | Required (prod) | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | Postgres DSN. Startup fails closed without it when `NODE_ENV=production`. |
| `OIDC_ISSUER`, `OIDC_AUDIENCE` | one of these group | Human identity. Optional `OIDC_JWKS_URI`, `OIDC_ROLES_CLAIM`, `OIDC_SITES_CLAIM`. |
| `MINEOS_API_KEYS_JSON` | one of these group | Machine credentials `[{id,key,role,sites}]`; hashed at boot. |
| `CORS_ORIGINS` | yes | Comma-separated SPA origin(s). Default-deny otherwise. |
| `RATE_LIMIT_PER_MIN` | recommended | Default 120 per actor. |
| `RATE_LIMIT_STORE` | no | `postgres` (default when DB set). `memory` only for single instance. |
| `PORT`, `HOST` | no | 8787 / 0.0.0.0. |
| `PG_POOL_MAX`, `PG_*_TIMEOUT_MS` | no | Pool size (10) and timeouts. |
| `TEMPORAL_ADDRESS`, `TEMPORAL_TASK_QUEUE` | optional | Enables workflow enqueue/relay. |

SPA build: `VITE_MINEOS_API_URL`, optional `VITE_MINEOS_API_TIMEOUT_MS`,
`VITE_OIDC_ISSUER`, `VITE_OIDC_CLIENT_ID`, `VITE_OIDC_REDIRECT_URI`
(root `.env.example`). Never put secrets in `VITE_*` values.

Secrets: inject via the orchestrator's secret store (Docker/K8s secrets,
AWS Secrets Manager, Vault). Never commit `.env` files. Rotate API keys by
deploying new `MINEOS_API_KEYS_JSON` values; old keys stop working at restart
(zero overlap exists today — rotate during a maintenance window, or run both
old and new keys in the JSON for the overlap and remove the old ones next
deploy). OIDC key rotation is handled via JWKS reload.

## 3. Release procedure

1. **Build** the API image: `docker build -f apps/api/Dockerfile -t mine-os-api:<git-sha> .`
   and the SPA: `npm run build` (set the `VITE_*` env for the target).
2. **Migrate**: `DATABASE_URL=... npm run db:migrate --workspace=@mine-os/api`
   (idempotent `CREATE ... IF NOT EXISTS`; never drops data). Run before
   starting the new version. Migrations are additive by policy.
3. **Deploy** the API instance(s). Startup validates: production requires
   identity + `DATABASE_URL` (exits 1 otherwise), logs the store/limiter kinds.
4. **Verify**: `GET /ready` → 200 with `storeReachable:true`; `GET /metrics`
   (admin) returns counters; a create+read round-trip per site.
5. **SPA** static files are served by the reverse proxy; deploy after the API
   it depends on is live (API is backward compatible with older SPAs).

**Rollback**: the API is stateless and the schema is additive, so rolling
back = redeploy the previous image tag. The previous version ignores newer
tables/columns. Never roll back a migration destructively while the newer
API may still write. If a release misbehaves: stop the new instances, redeploy
the old tag, keep the database untouched, and investigate from the audit log.

## 4. Reverse proxy (example)

```nginx
server {
  listen 443 ssl http2;
  server_name mineos.example.com;
  ssl_certificate     /etc/tls/fullchain.pem;
  ssl_certificate_key /etc/tls/privkey.pem;
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  # SPA: CSP tuned to the built bundle; API JSON is served with its own headers.
  add_header Content-Security-Policy "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self' https://mineos-api.example.com" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;

  location / { root /srv/mineos/dist; try_files $uri /index.html; }
  location /api/ {
    proxy_pass http://api_upstream/;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
    client_max_body_size 1m;
  }
}
server { listen 80; server_name mineos.example.com; return 301 https://$host$request_uri; }
```

The API itself already sends CSP/HSTS/frame/referrer headers on its responses;
the proxy covers static SPA content. Terminate TLS at the proxy (the API speaks
plain HTTP internally by design).

## 5. Health checks

- `GET /health` — liveness (process up; no dependencies).
- `GET /ready` — readiness: 200 only when the database is reachable; reports
  store kind, limiter kind, auth methods, Temporal configuration. Use it for
  load-balancer membership and pageable alerting.

## 6. Container security

The API image runs as the non-root `node` user (see `apps/api/Dockerfile`).
Further hardening for real deployments: read-only root filesystem, dropped
Linux capabilities, a seccomp profile, pinned image digests, and scanning
(`docker scout`/Trivy) in CI.
