FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json tsconfig.json schema.sql ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

RUN mkdir -p /data && chown -R node:node /data /app
USER node

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    ROUTER_DB_PATH=/data/router.db \
    ROUTER_REGION=VPS

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1

CMD ["node", "--experimental-strip-types", "src/server.ts"]
