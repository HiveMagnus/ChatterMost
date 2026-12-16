# syntax=docker/dockerfile:1.7
ARG RUNTIME_IMAGE=ghcr.io/hivemagnus/hive-node-runtime:26.15.0-1@sha256:c552e2e4c18ebaffe176d2baf6e1fc8165b8e327161f5595949b374f764b10c5
ARG PRISMA_IMAGE=ghcr.io/hivemagnus/hive-prisma-engines:6.19.3-1@sha256:76469981d2b4e6d7a5400267cf1cbaf3490c4249a9a78f503cc1f08eaa616c70
FROM ${PRISMA_IMAGE} AS engines
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*

FROM base AS build
# This stage runs on TARGETPLATFORM, including native Prisma engine generation.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY prisma/schema.prisma prisma/schema.prisma
# Verify the PostgreSQL engines against both the SDK revision and the
# platform-specific manifest. Generate offline so Prisma cannot fetch replacements.
COPY --from=engines /engines/ /engines/
RUN --network=none node --input-type=commonjs <<'JS'
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const manifest = require('/engines/manifest.json');
assert.equal(manifest.version, require('@prisma/client/package.json').version);
assert.equal(manifest.revision, require('@prisma/engines-version').enginesVersion);
assert.equal(manifest.platform, 'linux/' + (process.arch === 'x64' ? 'amd64' : process.arch));
for (const name of ['libquery_engine.so.node', 'schema-engine']) {
  const bytes = fs.readFileSync('/engines/' + name);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.sha256[name]);
}
JS
RUN --network=none set -eu; \
    case "$(uname -m)" in x86_64) platform=debian-openssl-3.0.x ;; aarch64) platform=linux-arm64-openssl-3.0.x ;; *) exit 1 ;; esac; \
    export PRISMA_SCHEMA_ENGINE_BINARY=/engines/schema-engine PRISMA_QUERY_ENGINE_LIBRARY=/engines/libquery_engine.so.node; \
    node_modules/.bin/prisma generate --schema prisma/schema.prisma; \
    for dir in node_modules/.prisma/client node_modules/@prisma/engines node_modules/prisma; do \
      rm -f "$dir"/libquery_engine*.so.node "$dir"/schema-engine-*; \
      install -m 755 /engines/libquery_engine.so.node "$dir/libquery_engine-$platform.so.node"; \
    done; \
    install -m 755 /engines/schema-engine "node_modules/@prisma/engines/schema-engine-$platform"; \
    node -e "require('/engines/libquery_engine.so.node')"; /engines/schema-engine --version
COPY src/ src/
COPY scripts/container.ts scripts/probe-tls.ts scripts/image-notices.ts scripts/
COPY scripts/schema-policy.mjs scripts/schema-policy.mjs
COPY prisma/migrations/ prisma/migrations/
COPY deploy/schema-policy.json deploy/schema-policy.json
COPY tsconfig.json ./
RUN npx tsc --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --esModuleInterop --skipLibCheck --outDir dist src/server/index.ts scripts/container.ts scripts/image-notices.ts
RUN node scripts/schema-policy.mjs inspect /app > schema.json

FROM build AS production-deps
# Prisma client declares tooling as optional peers; npm retains them even with omit.
RUN npm prune --omit=dev --omit=peer --ignore-scripts && npm cache clean --force
RUN node dist/scripts/image-notices.js prune

FROM build AS migration-deps
RUN npm pkg set dependencies.prisma="$(node -p "require('prisma/package.json').version")" && npm pkg delete devDependencies.prisma && npm prune --omit=dev --omit=peer --ignore-scripts && npm cache clean --force
RUN node dist/scripts/image-notices.js prune

FROM ${RUNTIME_IMAGE} AS runtime
USER root
WORKDIR /app
ARG VERSION=development
ARG REVISION=local
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="ChatterMost" \
      org.opencontainers.image.description="Mattermost-compatible supervised chat" \
      org.opencontainers.image.source="https://github.com/HiveMagnus/ChatterMost" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION \
      org.opencontainers.image.created=$CREATED
ENV NODE_ENV=production BUILD_NUMBER=$VERSION BUILD_HASH=$REVISION BUILD_DATE=$CREATED RELEASE_ID=$VERSION
COPY --from=production-deps /app/node_modules/ node_modules/
COPY --from=build /app/dist/ dist/
COPY --from=build /app/schema.json schema.json
COPY --from=production-deps /app/THIRD_PARTY_NOTICES.json ./
COPY package.json LICENSE NOTICE ./
COPY --from=engines /engines/manifest.json ./prisma-engines.json
RUN mkdir -p /var/lib/chattermost/files /var/lib/chattermost/profile-images && chown -R node:node /var/lib/chattermost
USER 1000:1000
EXPOSE 8065
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=5s --timeout=4s --start-period=30s --retries=12 CMD ["node", "dist/scripts/container.js", "health"]
ENTRYPOINT ["node", "dist/scripts/container.js"]
CMD ["serve"]

# Explicit migration image; build tools never enter the application image.
FROM runtime AS migrator
COPY --from=migration-deps /app/node_modules/ node_modules/
COPY --from=migration-deps /app/THIRD_PARTY_NOTICES.json ./
COPY --from=build /app/prisma/ prisma/
COPY --from=build /app/scripts/schema-policy.mjs scripts/schema-policy.mjs
COPY --from=build /app/deploy/schema-policy.json deploy/schema-policy.json
HEALTHCHECK NONE
CMD ["migrate"]

# A plain docker build produces the application, never the migration tooling.
FROM runtime AS application
