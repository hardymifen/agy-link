FROM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@11.24.0 --activate

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/tsconfig.json ./packages/protocol/
COPY apps/relay/package.json apps/relay/tsconfig.json ./apps/relay/
COPY apps/pwa/package.json apps/pwa/tsconfig.json ./apps/pwa/

RUN pnpm install --filter @agy-link/protocol --filter @agy-link/relay --filter @agy-link/pwa

COPY packages/protocol ./packages/protocol
COPY apps/relay ./apps/relay
COPY apps/pwa ./apps/pwa

RUN pnpm --filter @agy-link/protocol build && \
    pnpm --filter @agy-link/pwa build && \
    pnpm --filter @agy-link/relay build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8796

RUN corepack enable && corepack prepare pnpm@11.24.0 --activate

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/packages/protocol/package.json ./packages/protocol/
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/apps/relay/package.json ./apps/relay/
COPY --from=builder /app/apps/relay/dist ./apps/relay/dist
COPY --from=builder /app/apps/pwa/dist ./apps/pwa/dist

RUN pnpm install --prod --filter @agy-link/protocol --filter @agy-link/relay

EXPOSE 8796
CMD ["node", "apps/relay/dist/index.js"]
