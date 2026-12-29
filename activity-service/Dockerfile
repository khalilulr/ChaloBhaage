# ─────────────────────────────────────────────────────────────────────────────
# ChaloBhaage – activity-service
# Multi-stage Dockerfile (builder → production / development)
# Base: node:20-alpine  |  Non-root user in production  |  OpenSSL pre-installed
# ─────────────────────────────────────────────────────────────────────────────

# ══ Stage 1 – dependencies ════════════════════════════════════════════════════
FROM node:20-alpine AS deps

WORKDIR /app

# OpenSSL + libc compat required by Prisma's schema-engine binary on Alpine
RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm install --no-audit --no-fund --ignore-scripts

# ══ Stage 2 – builder ════════════════════════════════════════════════════════
FROM node:20-alpine AS builder

ARG PRISMA_ENGINES_MIRROR

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY --from=deps /app/node_modules ./node_modules
COPY prisma ./prisma/
RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'
COPY . .

RUN npm run build

# ══ Stage 3 – production ═════════════════════════════════════════════════════
FROM node:20-alpine AS production

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

# Create non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --omit=dev --ignore-scripts

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/contracts ./contracts

RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 3002

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3002/health/live || exit 1

# Migrations are run as a separate step (see docker-compose.yml)
CMD ["node", "dist/main"]

# ══ Stage 4 – development (used by docker-compose) ═══════════════════════════
FROM node:20-alpine AS development

ARG PRISMA_ENGINES_MIRROR

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm install --no-audit --no-fund --ignore-scripts

COPY prisma ./prisma/
RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'
COPY . .

RUN npm run build

EXPOSE 3002

HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3002/health/live || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]
