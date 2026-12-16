# MINE OS API — build from the repository root so workspace deps resolve:
#   docker build -f apps/api/Dockerfile -t mine-os-api .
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
COPY apps/api apps/api
COPY packages/contracts packages/contracts
COPY packages/agents packages/agents
COPY packages/engineering-core packages/engineering-core
COPY packages/ml packages/ml
RUN npm run build --workspace=@mine-os/api && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine AS run
WORKDIR /repo/apps/api
ENV NODE_ENV=production
USER node
COPY --from=build /repo/node_modules /repo/node_modules
COPY --from=build /repo/package.json /repo/package.json
COPY --from=build /repo/apps/api/dist ./dist
COPY --from=build /repo/apps/api/db ./db
COPY --from=build /repo/apps/api/package.json ./package.json
EXPOSE 8787
CMD ["node", "--enable-source-maps", "dist/index.js"]
