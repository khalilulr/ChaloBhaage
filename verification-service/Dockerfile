# ── Stage 1 – Builder ────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

ARG PRISMA_ENGINES_MIRROR

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --no-audit --no-fund --ignore-scripts

COPY tsconfig*.json nest-cli.json ./
COPY prisma ./prisma/
RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'

COPY config ./config/
COPY contracts ./contracts/
COPY src ./src/
RUN npm run build

# ── Stage 2 – Production dependencies ────────────────────────────────────────
FROM node:20-alpine AS prod-deps

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --omit=dev --no-audit --no-fund --ignore-scripts

# ── Stage 3 – Production runtime ─────────────────────────────────────────────
FROM node:20-alpine AS production

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat \
    && addgroup -g 1001 -S appgroup \
    && adduser -u 1001 -S appuser -G appgroup

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/config ./config
COPY --from=builder /app/contracts ./contracts
COPY package.json ./

USER appuser

EXPOSE 3003

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3003/health/live || exit 1

CMD ["node", "dist/main"]

# ── Stage 4 – Development (used by docker-compose) ───────────────────────────
FROM node:20-alpine AS development

ARG PRISMA_ENGINES_MIRROR

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN NODE_OPTIONS="--dns-result-order=ipv4first" npm ci --no-audit --no-fund --ignore-scripts

COPY . .

RUN NODE_OPTIONS="--dns-result-order=ipv4first" sh -c 'for i in 1 2 3; do npx prisma generate && exit 0; [ "$i" -eq 3 ] && exit 1; sleep 3; done'
RUN npm run build

EXPOSE 3003

HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3003/health/live || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]
