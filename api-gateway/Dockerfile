# ─────────────────────────────────────────────────────────────────────────────
# ChaloBhaage – api-gateway
# Multi-stage Dockerfile (deps -> builder -> production / development)
# Base: node:20-alpine  |  Non-root user in production  |  Stateless (no DB)
# ─────────────────────────────────────────────────────────────────────────────

# ══ Stage 1 – dependencies ════════════════════════════════════════════════════
FROM node:20-alpine AS deps

WORKDIR /app

COPY package*.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts

# ══ Stage 2 – builder ════════════════════════════════════════════════════════
FROM node:20-alpine AS builder

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

RUN npm run build

# ══ Stage 3 – production ═════════════════════════════════════════════════════
FROM node:20-alpine AS production

WORKDIR /app

RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/openapi.json ./openapi.json

RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "dist/main"]

# ══ Stage 4 – development ════════════════════════════════════════════════════
FROM node:20-alpine AS development

WORKDIR /app

COPY package*.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts

COPY . .

RUN npm run build

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "dist/main"]
