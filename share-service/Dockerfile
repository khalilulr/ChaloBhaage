# ─────────────────────────────────────────────────────────────────────────────
# ChaloBhaage – share-service
# Multi-stage Dockerfile (deps -> builder -> production / development)
# Base: node:20-alpine  |  Non-root user in production  |  OpenSSL + sharp musl
# ─────────────────────────────────────────────────────────────────────────────

FROM node:20-alpine AS deps
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat fontconfig ttf-dejavu
COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --no-audit --no-fund

FROM node:20-alpine AS builder
ARG PRISMA_ENGINES_MIRROR
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat fontconfig ttf-dejavu
COPY --from=deps /app/node_modules ./node_modules
COPY prisma ./prisma/
RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'
COPY . .
RUN npm run build

FROM node:20-alpine AS production
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat fontconfig ttf-dejavu
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/contracts ./contracts

RUN chown -R appuser:appgroup /app
USER appuser
EXPOSE 3007

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3007/health/live || exit 1

CMD ["node", "dist/main"]

FROM node:20-alpine AS development
ARG PRISMA_ENGINES_MIRROR
WORKDIR /app
RUN apk add --no-cache openssl libc6-compat fontconfig ttf-dejavu
COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --no-audit --no-fund
COPY prisma ./prisma/
RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'
COPY . .
RUN npm run build

EXPOSE 3007

HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3007/health/live || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]
