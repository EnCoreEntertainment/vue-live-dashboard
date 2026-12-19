# syntax=docker/dockerfile:1.7

# ---------- production dependencies ----------
FROM node:22-alpine AS deps
WORKDIR /app

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# Only the server workspace is installed: the web workspace and root devDeps
# (ESLint, Playwright, Vitest) are not needed in the API image.
COPY package.json package-lock.json ./
COPY shared/package.json ./shared/package.json
COPY server/package.json ./server/package.json
COPY web/package.json ./web/package.json
RUN npm ci --omit=dev \
      --workspace @live-dashboard/server \
      --workspace @live-dashboard/shared \
      --include-workspace-root=false \
      --ignore-scripts --no-audit --no-fund

# ---------- build ----------
FROM node:22-alpine AS build
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY shared ./shared
COPY server ./server

# tsup is used in the regular build; for the lean image the same ESM bundle is
# produced directly with esbuild (which tsup uses under the hood). The shared
# package is inlined, Fastify/ws stay external and come from node_modules.
RUN npx --yes esbuild@0.27.7 server/src/index.ts \
      --bundle --format=esm --platform=node --target=node22 \
      --outfile=server/dist/index.js --sourcemap \
      --alias:@live-dashboard/shared=./shared/src/index.ts \
      --external:fastify --external:@fastify/websocket --external:ws

# ---------- runtime ----------
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STATE_FILE=/data/state.json

COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server/dist ./dist
COPY --from=deps --chown=node:node /app/package.json ./package.json

# Workspace symlinks are not needed: shared is bundled into dist/index.js.
RUN rm -rf node_modules/@live-dashboard \
    && mkdir -p /data \
    && chown node:node /data

# Never run the app as root.
USER node

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
