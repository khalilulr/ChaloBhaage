# ── Stage 1: build ────────────────────────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN npm ci

COPY tsconfig*.json nest-cli.json ./
COPY prisma ./prisma/
COPY src ./src/

RUN npm run db:generate
RUN npm run build

# ── Stage 2: production image ─────────────────────────────────────────────────
FROM node:20-alpine AS production

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

RUN apk add --no-cache openssl libc6-compat

COPY --from=builder /app/package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist/
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma/
COPY --from=builder /app/prisma ./prisma/

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3001/health/live || exit 1

CMD ["node", "dist/main"]

# ── Stage 3: development (used by docker-compose) ─────────────────────────────
FROM node:20-alpine AS development

WORKDIR /app
ENV NODE_ENV=development
ENV PORT=3001

RUN apk add --no-cache openssl libc6-compat

COPY package*.json ./
RUN npm install

COPY tsconfig*.json nest-cli.json ./
COPY prisma ./prisma/

RUN npx prisma generate

COPY src ./src/

RUN npm run build

EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3001/health/live || exit 1

CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main"]
