# ChaloBhaage – notification-service

Owns push device tokens (`device_tokens`), notification preferences (`notification_prefs`), durable notification delivery queue (`notifications`), transactional `outbox`, and idempotent event deduplication (`processed_events`) for ChaloBhaage.

## Quick start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build -d
# Postgres 16 on localhost:5439, RabbitMQ on localhost:5677 (UI :15677), notification-service on :3010
curl http://localhost:3010/health/ready
docker compose down -v
```

## Running locally (without Docker Compose app container)

```bash
npm install
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

## Database migrations

```bash
npx prisma migrate deploy
npx prisma migrate status
npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code
```

Never edit an applied migration; create a new numbered folder (e.g. `0002_...`).

## Verification

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit
```

## Environment variables

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `PORT` | No | `3010` | HTTP listen port |
| `NODE_ENV` | No | `development` | `development` \| `test` \| `production` |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `DATABASE_URL` | Yes | — | PostgreSQL 16 connection URL |
| `DB_POOL_MAX` | No | `20` | Prisma connection pool limit |
| `RABBITMQ_URL` | Yes | — | RabbitMQ AMQP URL |
| `CONSUMER_PREFETCH` | No | `10` | RabbitMQ channel prefetch |
| `OUTBOX_POLL_INTERVAL_MS` | No | `1000` | Outbox relay poll interval (ms) |
| `OUTBOX_BATCH_SIZE` | No | `50` | Outbox relay batch size |
| `MERGE_BATCH_SIZE` | No | `100` | Subject purge delete batch size |
| `IDENTITY_JWKS_URL` | Yes | — | Identity JWKS endpoint for RS256 JWT verification |
| `JWKS_COOLDOWN_MS` | No | `30000` | JWKS refresh cooldown (ms) |
| `INTERNAL_API_TOKEN` | Yes | — | Shared secret for admin/internal endpoints |
| `PUSH_MODE` | No | `log` (dev/test), `fcm` (prod) | `log` (`LogPushProvider`) or `fcm` (`FcmPushProvider` HTTP v1) |
| `FCM_SERVICE_ACCOUNT_JSON` | When `PUSH_MODE=fcm` | — | Google service account JSON (`project_id`, `client_email`, `private_key`). **Startup fails in `fcm` mode (including production default) without valid JSON.** |
| `TEMPLATES_CONFIG_PATH` | No | `./config/templates.json` | Path to AJV-validated English push templates |
| `WORKER_POLL_INTERVAL_MS` | No | `1000` | Sender worker poll interval (ms) |
| `WORKER_BATCH_SIZE` | No | `50` | Sender worker `FOR UPDATE SKIP LOCKED` batch size |
| `MAX_DELIVERY_ATTEMPTS` | No | `5` | Max attempts before marking notification `failed` |
| `WORKER_RETRY_BASE_MS` | No | `1000` | Exponential backoff base delay (ms) |
| `WORKER_RETRY_MAX_MS` | No | `60000` | Exponential backoff max delay (ms) |

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/v1/devices` | Bearer JWT (guest or user) | Register or reassign `{ platform: 'ios'\|'android', token }`; returns masked token only |
| `DELETE` | `/v1/devices/{token}` | Bearer JWT (guest or user) | Remove caller's token; idempotent `204` (non-owner tokens also return `204` without deleting) |
| `GET` | `/v1/notification-prefs` | Bearer JWT (guest or user) | Get caller's `{ subject_id, push_enabled }` (defaults to `true`) |
| `PUT` | `/v1/notification-prefs` | Bearer JWT (guest or user) | Update `{ push_enabled: boolean }` |
| `POST` | `/admin/notifications/test` | `X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role: super_admin` | Queue an `admin_test` push notification `{ subject_id, title, body }`; returns no tokens (`support` role gets `403 ADMIN_ROLE_REQUIRED`) |
| `GET` | `/health/live` | Public | Liveness probe |
| `GET` | `/health/ready` | Public | Readiness probe (Postgres + RabbitMQ) |
| `GET` | `/metrics` | Public | Prometheus metrics (`prom-client`) |

## Events consumed and published

Consumed from `chalobhaage.events` (topic exchange, durable queues `notification.<event>`, 5 delayed retry tiers, DLQ `notification.<event>.dlq`, contract-validated via `contracts/*.v1.json`):

- `activity.verified`
- `activity.flagged`
- `appeal.resolved`
- `level.cleared`
- `rank.changed`
- `badge.awarded`
- `user.levels_blocked.changed`
- `account.merged` (moves guest tokens & prefs with user prefs winning; publishes `account.merge.acked` `{ merge_id, service: 'notification' }` via outbox)
- `subject.deleted` (purges `device_tokens`, `notifications`, and `notification_prefs` in batches; idempotent)

## Message mapping (`config/templates.json`)

| Event | Recipient | Guests eligible | Message body | Privacy / safety notes |
| --- | --- | --- | --- | --- |
| `activity.verified` | `owner_id` | Yes | `Run verified` | — |
| `activity.flagged` | `owner_id` | Yes | `Run needs review` | Never includes flag reason or `risk_level` |
| `appeal.resolved` | `user_id` | No | `Your appeal has been reviewed. Open the app to see the result.` | Identical neutral text for `overturned` and `upheld`; never includes `outcome` |
| `level.cleared` | `user_id` | No | `Level {level} cleared` | Interpolates `payload.level` |
| `rank.changed` | `user_id` | No | `You reached {tier}` | Interpolates `payload.tier` |
| `badge.awarded` | `user_id` | No | `New badge` | — |
| `user.levels_blocked.changed` | `user_id` | No | `true`: `Levels are unavailable for your account`<br>`false`: `Levels are available again` | — |

## Assumptions

- **Port `3010`**: Assigned for `notification-service`; local compose Postgres uses `5439` and RabbitMQ uses `5677`/`15677`.
- **Default title**: Push notifications use `"ChaloBhaage"` as the default notification title (`config/templates.json`).
- **Default preference**: Subjects without a `notification_prefs` row default to `push_enabled = true`.
- **No active tokens**: If a subject has `push_enabled = true` but zero active (non-disabled) device tokens, the worker marks the notification `skipped` rather than retrying or failing.
- **Partial delivery across multiple tokens**: If a subject has multiple active tokens and at least one succeeds, the notification is marked `sent` (while any `invalid_token` tokens are disabled immediately) to avoid duplicate pushes on retry.
- **Token masking & error sanitization**: Device tokens are never returned by HTTP endpoints, are masked to `***<last4>` in logs, and `notifications.last_error` stores only sanitized status codes (never tokens or payload text).
- **Platform enum**: `POST /v1/devices` accepts `'ios' | 'android'`, while `device_tokens.platform` also allows `'web'` at the DB constraint level for future expansion.
- **Admin auth**: Uses `X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role` (`super_admin` required) matching `wallet-service` until `admin-service` exists.
