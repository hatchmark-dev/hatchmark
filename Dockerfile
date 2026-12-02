# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter "hatchmark..." \
  && pnpm --filter "hatchmark..." build \
  && pnpm --filter hatchmark deploy --prod --legacy /opt/hatchmark \
  && cp LICENSE NOTICE /opt/hatchmark/

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
  HATCHMARK_STATE_DIR=/data
COPY --from=build /opt/hatchmark /opt/hatchmark
RUN chmod +x /opt/hatchmark/dist/cli/bin.js \
  && ln -s /opt/hatchmark/dist/cli/bin.js /usr/local/bin/hatchmark \
  && mkdir -p /data /project \
  && chown node:node /data
USER node
WORKDIR /opt/hatchmark
RUN node --input-type=module -e "import { DuckDBInstance } from '@duckdb/node-api'; \
  const db = await (await DuckDBInstance.create(':memory:')).connect(); \
  for (const name of ['postgres', 'mysql', 'sqlite', 'httpfs', 'azure']) await db.run('INSTALL ' + name); \
  await db.run('INSTALL mssql FROM community').catch((e) => console.warn('mssql extension not installed: ' + e.message));"
WORKDIR /project
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["hatchmark"]
CMD ["serve", "--host", "0.0.0.0", "--port", "8080"]
