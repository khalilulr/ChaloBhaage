# ChaloBhaage Local Development Runbook

## Prerequisites

- Docker Desktop / Docker Engine with Docker Compose v2+
- Node.js 22+ (for running `scripts/seed-dev.ts`)
- Example dev environment file: `.env.dev` (dev-only placeholder keys and tokens; never use in production)

## Start the Stack

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev up --build -d
```

## Check Stack Health & Seed Verification

Check container status:

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev ps
```

Run the readiness + admin/config verification script (waits up to 5 minutes for all services):

```bash
node scripts/seed-dev.ts
```

## View Per-Service Logs

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev logs <service> --tail 30
```

For example:

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev logs api-gateway --tail 30
```

## Reset the Stack (Destroy Volumes & Re-initialize)

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev down -v
```

## Published Ports

| Component | Host Port | Container Port | Notes |
| --- | --- | --- | --- |
| `api-gateway` | `3000` | `3000` | Public HTTP/WS entry point (`/v1/*`, `/rooms/*`, `/s/*`) |
| `identity-service` | `3001` | `3001` | Auth, JWKS (`/.well-known/jwks.json`) |
| `activity-service` | `3002` | `3002` | Activity uploads & GPS tracks |
| `verification-service` | `3003` | `3003` | Anti-cheat assessment & appeals |
| `wallet-service` | `3004` | `3004` | Coin ledger & shop |
| `progression-service` | `3005` | `3005` | Levels, streaks, leaderboard |
| `room-service` | `3006` | `3006` | Live rooms & WebSocket gateway |
| `share-service` | `3007` | `3007` | Share cards & `/s/*` redirects |
| `subscription-service` | `3008` | `3008` | Premium entitlements (`STORE_MODE=fake`) |
| `config-service` | `3009` | `3009` | Versioned gameplay/shop config |
| `notification-service` | `3010` | `3010` | Device tokens & push (`PUSH_MODE=log`) |
| `admin-service` | `3011` | `3011` | Admin API (`/admin-api/*`, not exposed via gateway) |
| `postgres` | `5432` | `5432` | Single PostgreSQL 16 instance, isolated DB & user per service |
| `rabbitmq` | `5672` / `15672` | `5672` / `15672` | AMQP broker (`5672`) & Management UI (`15672`, `guest`/`guest`) |
| `redis` | `6379` | `6379` | Gateway rate limiting & room state |
| `minio` | `9000` / `9001` | `9000` / `9001` | S3 API (`9000`) & Console (`9001`, `minioadmin`/`minioadmin`) |

## Finding Dead-Lettered Messages

1. Open the RabbitMQ Management UI at `http://localhost:15672` (`guest` / `guest`) and inspect queues ending in `.dlq` or `.dead`.
2. Or list all queues and message counts from the CLI:

```bash
docker compose -f docker-compose.dev.yml --env-file .env.dev exec rabbitmq rabbitmqctl list_queues name messages
```

## Known Mismatches

1. **`share-service` internal caller token mismatch**: `share-service` (`src/modules/clients/activity.client.ts`, `room.client.ts`) sends its own `INTERNAL_API_TOKEN` as `X-Internal-Token` when calling `activity-service` (`ACTIVITY_URL`) and `room-service` (`ROOM_URL`), and has no separate `ACTIVITY_TOKEN`/`ACTIVITY_SERVICE_TOKEN` or `ROOM_TOKEN` env var in `.env.example` or `app.config.ts`. With distinct per-service `INTERNAL_API_TOKEN` values, `share-service` -> `activity-service` and `share-service` -> `room-service` internal calls fail with `401`.
2. **`progression-service/.env.example` omitted token vars**: `progression-service/src/common/config/app.config.ts` reads `CONFIG_SERVICE_TOKEN`, `VERIFICATION_TOKEN`, and `WALLET_TOKEN` (falling back to `INTERNAL_API_TOKEN`), but `progression-service/.env.example` omits all three variables.
3. **`.env.example` downstream port mismatches**:
   - `progression-service/.env.example` sets `CONFIG_SERVICE_URL=http://localhost:3007` (`3007` is `share-service`; `config-service` is `3009`).
   - `admin-service/.env.example` sets `SUBSCRIPTION_URL=http://subscription-service:3006` (`3006` is `room-service`; `subscription-service` is `3008`) and `CONFIG_URL=http://config-service:3007` (`3007` is `share-service`; `config-service` is `3009`).
4. **Caller token/URL naming inconsistencies across services**: `verification-service` expects `ACTIVITY_SERVICE_URL` + `ACTIVITY_SERVICE_TOKEN`, whereas `admin-service` and `share-service` expect `ACTIVITY_URL` (+ `ACTIVITY_TOKEN` in `admin-service`). Similarly, `progression-service` expects `CONFIG_SERVICE_URL` + `CONFIG_SERVICE_TOKEN`, whereas `admin-service` and `api-gateway` expect `CONFIG_URL` (+ `CONFIG_TOKEN` in `admin-service`).
5. **Dockerfile `HEALTHCHECK` vs readiness path**: All 12 service `Dockerfile`s probe `/health/live`, whereas `docker-compose.dev.yml` and `api-gateway` `/health/services` probe `/health/ready` (all 12 services expose `/health/ready`).
