# ChaloBhaage – subscription-service

Owns ChaloBhaage's store subscriptions (`subscriptions`), raw verification receipts (`receipts`), materialized user entitlement state (`user_premium`), transactional `outbox`, and `processed_events`.

> **Important (Client Token Refresh):** The client app **must refresh its access token** after a purchase, restore, or subscription change because `identity-service` embeds the `premium` claim in issued JWT access tokens (`users.premium` is updated asynchronously via `premium.changed`).

## Quick start (local)

```bash
cd subscription-service
cp .env.example .env
npm ci
npx prisma generate
npx prisma migrate deploy
npm run build
npm start
```

- Default HTTP port: `3008`
- Public Swagger docs (non-production): `http://localhost:3008/docs`

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3008` | HTTP listen port |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `DATABASE_URL` | **Yes** | — | PostgreSQL 16 connection string |
| `DB_POOL_MAX` | No | `20` | Prisma connection pool limit |
| `RABBITMQ_URL` | **Yes** | — | AMQP connection URL |
| `CONSUMER_PREFETCH` | No | `10` | RabbitMQ consumer prefetch count |
| `OUTBOX_POLL_INTERVAL_MS` | No | `1000` | Outbox relay poll interval (ms) |
| `OUTBOX_BATCH_SIZE` | No | `50` | Max outbox rows claimed per batch |
| `IDENTITY_JWKS_URL` | **Yes** | — | JWKS endpoint on `identity-service` |
| `JWKS_COOLDOWN_MS` | No | `30000` | JWKS refresh cooldown (ms) |
| `INTERNAL_API_TOKEN` | **Yes** | — | Shared secret for `X-Internal-Token` |
| `STORE_MODE` | No | `fake` | `fake` (`FakeVerifier` for Google) or `live` (`GooglePlayVerifier`) |
| `GOOGLE_PLAY_PACKAGE` | **Live mode** | — | Android package name (e.g. `in.chalobhaage.app`); fallback `GOOGLE_PLAY_PACKAGE_NAME` |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | **Live mode** | — | Service account JSON (`client_email`, `private_key`); fallback `GOOGLE_SERVICE_ACCOUNT_JSON` |
| `WEBHOOK_SECRET` | For webhook | — | Shared secret verified in constant time via `X-Webhook-Secret`; fallback `GOOGLE_WEBHOOK_SECRET` |
| `GOOGLE_PUBSUB_AUDIENCE` | No | `""` | Optional Cloud Pub/Sub audience metadata |

In `STORE_MODE=live`, startup fails fast if `GOOGLE_PLAY_PACKAGE` or `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (with `client_email` and `private_key`) is missing or invalid.

## Endpoints

### Public (`/v1`, Bearer RS256 JWT; guests rejected with `403 ACCOUNT_REQUIRED`)
- `GET /v1/subscription` — Returns `{ premium, status, product_id, current_period_end, auto_renew }`.
- `POST /v1/subscription/verify` — Body `{ store, product_id, purchase_token }`, requires `Idempotency-Key` header. Errors: `RECEIPT_INVALID` (422), `SUBSCRIPTION_OWNED_BY_OTHER` (409), `IDEMPOTENCY_CONFLICT` (409), `ACCOUNT_REQUIRED` (403), `NOT_IMPLEMENTED` (501 for Apple).
- `POST /v1/subscription/restore` — Body `{ purchases?: [{ store, product_id, purchase_token }] }`. Re-verifies and rebinds only the caller's own purchases (`409 SUBSCRIPTION_OWNED_BY_OTHER` if owned by another user).

### Internal (`X-Internal-Token`)
- `GET /internal/users/:id/premium` — Returns `{ user_id, premium, premium_until }`.

### Admin (`X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role` in `support | super_admin`)
- `POST /admin/subscriptions/grant` — Body `{ user_id, days, note }` (`note` 5..500 chars; creates `store='admin'` subscription).
- `POST /admin/subscriptions/revoke` — Body `{ user_id, note }` (cancels active/grace subscriptions and recomputes premium).
- `GET /admin/subscriptions/:user_id` — Returns user premium summary, subscriptions, and receipts.

### Webhooks
- `POST /webhooks/google` — Checks `X-Webhook-Secret` first (`401` on mismatch), parses Google Cloud Pub/Sub push envelopes (`400` on malformed envelope, `200` ignored if valid Pub/Sub envelope lacks `subscriptionNotification`), deduplicates by `message.messageId` in `processed_events`, re-verifies with Google Play / fake verifier, and applies state changes in a transaction.
- `POST /webhooks/apple` — Returns `501 NOT_IMPLEMENTED`.

### Operations
- `GET /health/live` — Process liveness probe.
- `GET /health/ready` — Readiness probe (PostgreSQL + RabbitMQ).
- `GET /metrics` — Prometheus metrics (`subscription_http_requests_total`, `subscription_outbox_backlog`, `subscription_dead_letters_total`, `subscriptions_expired_total`).

## Events & Background Jobs

- **Publishes:** `premium.changed` (`contracts/premium.changed.v1.json`) via transactional `outbox` to `chalobhaage.events` only when the boolean `premium` value transitions (`false <-> true`).
- **Consumes:** `subject.deleted` (`contracts/subject.deleted.v1.json`) on `subscription.subject.deleted.queue`, purging `receipts`, `subscriptions`, `idempotency_keys`, and `user_premium` in bounded batches with idempotent `processed_events`.
- **Expiry job:** Runs every 5 minutes under a PostgreSQL transaction advisory lock (`subscription:job:expiry`), marking past-due `active`/`grace` subscriptions `expired` and emitting `premium.changed(false)` if `premium` flips.

## Verification & OpenAPI

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit -- --coverage
TESTCONTAINERS_RYUK_DISABLED=true npx jest test/api.integration.spec.ts --runInBand
TESTCONTAINERS_RYUK_DISABLED=true npx jest test/events.integration.spec.ts --runInBand
```

## Assumptions

1. `premium.changed` is emitted only when the boolean `premium` value transitions (`false <-> true`); `user_premium.premium_until` is updated silently on every recompute.
2. In `STORE_MODE=fake`, `store='google'` routes to `FakeVerifier` (`fake:<status>:<days>`) while `store='apple'` always routes to `AppleVerifier` (`501 NOT_IMPLEMENTED`) so Apple stub behavior is consistent across modes.
3. An auxiliary `idempotency_keys` table stores `POST /v1/subscription/verify` idempotency fingerprints and responses so `receipts.raw` remains strictly raw store/admin receipt data.
4. `POST /v1/subscription/restore` accepts `{ purchases?: [...] }` and, when omitted, re-verifies tokens from the caller's own stored store receipts.
5. `POST /admin/subscriptions/revoke` cancels all currently `active` or `grace` subscriptions for the target user and recomputes `user_premium`.
6. In `GooglePlayVerifier`, `SUBSCRIPTION_STATE_ON_HOLD`, `SUBSCRIPTION_STATE_PAUSED`, `SUBSCRIPTION_STATE_PENDING`, `SUBSCRIPTION_STATE_UNSPECIFIED`, and `SUBSCRIPTION_STATE_EXPIRED` map to `expired`; `revocationContext` or refunded/revoked states map to `refunded`. `original_txn_id` strips renewal `..N` suffixes from `latestOrderId` (falling back to a SHA-256 hash of `purchaseToken`).
