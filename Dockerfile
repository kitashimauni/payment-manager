FROM node:26.13.1-bookworm-slim AS deps

WORKDIR /app

# Node.js 26 no longer bundles Corepack; install the pinned package manager.
RUN npm install --global pnpm@11.21.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS builder

COPY . .
ENV DOCKER_BUILD=1 \
    NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

# Drizzle Kit is a devDependency and is deliberately excluded from the runner.
FROM deps AS migrate

COPY drizzle.config.ts tsconfig.json ./
COPY drizzle ./drizzle
COPY src/server/db/schema.ts ./src/server/db/schema.ts
COPY scripts/bootstrap-single-user.mjs ./scripts/bootstrap-single-user.mjs
CMD ["pnpm", "db:migrate"]

# Independent DB worker. Node 26 can strip types from the small, dependency-
# free recurrence calculation module directly; Next.js is not required here.
FROM deps AS scheduler

COPY --chown=node:node src/lib/recurring.ts ./src/lib/recurring.ts
COPY --chown=node:node src/lib/payment-amount.ts ./src/lib/payment-amount.ts
COPY --chown=node:node src/lib/types.ts ./src/lib/types.ts
COPY --chown=node:node src/server/recurring ./src/server/recurring
COPY --chown=node:node scripts/run-recurring-scheduler.mjs ./scripts/run-recurring-scheduler.mjs
# deploy.sh uses umask 077; COPY can preserve restrictive source modes.
# Include implicit parent directories, which may still be owned by root.
RUN chown -R node:node /app/src /app/scripts \
    && find /app/src /app/scripts -type d -exec chmod 0700 {} + \
    && find /app/src /app/scripts -type f -exec chmod 0600 {} +
ENV NODE_ENV=production
USER node
CMD ["node", "scripts/run-recurring-scheduler.mjs"]

FROM node:26.13.1-bookworm-slim AS runner

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public

USER node
EXPOSE 3000
CMD ["node", "server.js"]
