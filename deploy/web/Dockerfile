# MINE OS SPA image: build the Vite bundle, serve it with nginx which also
# reverse-proxies /api to the API container (single-origin deployment).
# Build from the repository root:
#   docker build -f deploy/web/Dockerfile -t mine-os-web .
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/core-runtime/package.json apps/core-runtime/
COPY packages/contracts/package.json packages/contracts/
COPY packages/agents/package.json packages/agents/
COPY packages/engineering-core/package.json packages/engineering-core/
COPY packages/ml/package.json packages/ml/
RUN npm ci --ignore-scripts
COPY index.html tsconfig.json vite.config.ts postcss.config.js tailwind.config.js ./
COPY src src
# Site/engineering JSON configs imported by the SPA (config-driven, no code changes per site).
COPY pilot-data pilot-data
COPY packages packages
# Same-origin API through the nginx proxy by default; override for split origins.
ARG VITE_MINEOS_API_URL=/api
ARG VITE_OIDC_ISSUER=
ARG VITE_OIDC_CLIENT_ID=
ARG VITE_OIDC_REDIRECT_URI=
ENV VITE_MINEOS_API_URL=$VITE_MINEOS_API_URL \
    VITE_OIDC_ISSUER=$VITE_OIDC_ISSUER \
    VITE_OIDC_CLIENT_ID=$VITE_OIDC_CLIENT_ID \
    VITE_OIDC_REDIRECT_URI=$VITE_OIDC_REDIRECT_URI
RUN npm run build

FROM nginx:1.27-alpine AS run
COPY deploy/web/nginx.conf /etc/nginx/nginx.conf
RUN rm -f /etc/nginx/conf.d/default.conf
COPY --from=build /repo/dist /usr/share/nginx/html
RUN chown -R nginx:nginx /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["nginx", "-g", "daemon off;"]
