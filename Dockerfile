FROM node:24-bookworm AS backend
ENV SCARF_ANALYTICS=false
RUN --mount=type=bind,source=rundrop-coordinator,target=/src --mount=type=secret,id=ca \
    set -eu; mkdir /app; cd /app; cp -r /src/. .; \
    if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi; \
    npm ci --no-audit; npx prisma generate; npm run build; \
    npm prune --omit=dev --no-audit; mkdir /runtime; mv dist node_modules prisma package.json /runtime/
FROM node:24-bookworm-slim AS base
WORKDIR /app
FROM base AS api
COPY --from=backend /usr/lib/*/libssl.so.3 /usr/lib/*/libcrypto.so.3 /usr/lib/
COPY --from=backend --chown=node:node /runtime/ ./
USER node
ENV NODE_ENV=production HOST=0.0.0.0
CMD ["node","dist/index.js"]
