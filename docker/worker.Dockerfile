# Atlas worker + operational CLIs (migrate, seed, embedding migration, eval).
# The TypeScript sources are bundled by esbuild (scripts/build-worker.mjs);
# npm packages are installed without dev dependencies.
ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN node scripts/build-worker.mjs

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    LOCAL_BLOB_DIR=/data/blobs \
    WORKER_HEALTH_PORT=3201
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
# SQL migrations (source of truth), seed corpus and evaluation datasets.
COPY --chown=node:node db ./db
COPY --chown=node:node seed ./seed
COPY --chown=node:node eval/datasets ./eval/datasets
RUN mkdir -p /data/blobs && chown node:node /data/blobs
USER node
EXPOSE 3201
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3201/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/worker.mjs"]
