# ChaloBhaage · identity-service

> **Status**: Step 1 complete (skeleton). Steps 2–8 in progress.

Identity microservice for the ChaloBhaage running/walking app. It owns `identity_db` and handles:
guest creation · sign-up / sign-in (Google, Apple, email) · JWT issuance and refresh · guest-to-account merges · account deletion · event publishing via transactional outbox.

---

## Quick start (one command)

```bash
# 1. Copy and populate the env file (minimum: JWT keys – see below)
cp .env.example .env

# 2. Start Postgres, RabbitMQ and the service
docker compose up --build
```

The service listens on **http://localhost:3001**.  
Swagger UI: **http://localhost:3001/docs**  
RabbitMQ management: **http://localhost:15672** (guest/guest)

---

## Generating a keypair for local development

```bash
npx ts-node scripts/generate-keys.ts
```

Copy the printed `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY` values into `.env` (or supply multi-line PEMs or single-line PEMs with literal `\n`).

---

## Running together with other services

Other ChaloBhaage services verify JWTs issued by `identity-service` via its JWKS endpoint:

- **HTTP port:** `3001` (configured by the `PORT` environment variable, default `3001`)
- **JWKS URL:**
  - From processes on the same host (outside Docker): `http://localhost:3001/.well-known/jwks.json`
  - From another Docker Compose stack on the host (using `extra_hosts: ["host.docker.internal:host-gateway"]`): `http://host.docker.internal:3001/.well-known/jwks.json`
  - From another container on the same Docker network: `http://identity:3001/.well-known/jwks.json` (or `http://identity-service:3001/.well-known/jwks.json`)
- **Health endpoints:**
  - Liveness: `GET http://localhost:3001/health/live`
  - Readiness (Postgres + RabbitMQ): `GET http://localhost:3001/health/ready`

---

## Running without Docker (dev mode)

```bash
# Prerequisites: Node 20, Postgres 16, RabbitMQ 3 running locally

npm install
npm run db:generate          # generate Prisma client
npm run db:migrate           # apply pending migrations (prisma migrate deploy)
npm run start:dev            # hot-reload
```

---

## Database migrations

All schema changes go through **Prisma Migrate** (`prisma/migrations/`). Never use `prisma db push` and never edit an already-applied migration.

```bash
# Create a new migration locally during development
npm run db:migrate:dev -- --name <describe_change>

# For raw SQL features (e.g. citext, CHECK constraints, partial indexes):
npx prisma migrate dev --create-only --name <describe_change>
# edit the generated migration.sql, then apply:
npm run db:migrate

# Verify migration history and zero schema drift against Postgres
npx prisma migrate status
npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code
```

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL connection string |
| `RABBITMQ_URL` | — | RabbitMQ AMQP URL |
| `JWT_PRIVATE_KEY` | — | RSA-2048 private key (PEM, `\n` escaped) |
| `JWT_PUBLIC_KEY` | — | RSA-2048 public key (PEM, `\n` escaped) |
| `JWT_KID` | `kid-1` | Key ID embedded in JWT header |
| `ACCESS_TOKEN_TTL_S` | `900` | Access token lifetime in seconds |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | Refresh token lifetime (users) |
| `GUEST_EXPIRY_DAYS` | `30` | Days until a guest expires |
| `ARGON2_MEMORY_KIB` | `65536` | Argon2id memory cost (KiB) |
| `ARGON2_TIME_COST` | `3` | Argon2id time cost |
| `ARGON2_PARALLELISM` | `4` | Argon2id parallelism |
| `GOOGLE_CLIENT_IDS` | — | Comma-separated Google OAuth client IDs |
| `APPLE_CLIENT_IDS` | — | Comma-separated Apple Service IDs |
| `DELETION_GRACE_DAYS` | `7` | Days before soft-deleted accounts are anonymised |
| `PORT` | `3001` | HTTP port |
| `LOG_LEVEL` | `info` | Pino log level |
| `OTEL_SERVICE_NAME` | `identity-service` | OpenTelemetry service name |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(blank)_ | OTLP endpoint (omit to disable) |

---

## Running tests

```bash
# Unit tests (no database, fast)
npm run test:unit

# Unit tests with coverage (must reach 90% on domain logic)
npm run test:unit -- --coverage

# Integration tests (Testcontainers – needs Docker)
npm run test:integration

# API / supertest tests (Testcontainers – needs Docker)
npm run test:api

# All tests
npm test
```

---

## Endpoints (summary)

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/v1/guests` | None | Create or reuse a guest |
| `POST` | `/v1/auth/signup` | Optional (guest token for merge) | Sign up |
| `POST` | `/v1/auth/login` | Optional (guest token for merge) | Log in |
| `POST` | `/v1/auth/refresh` | None | Rotate refresh token |
| `POST` | `/v1/auth/logout` | Bearer | Revoke session family |
| `GET` | `/v1/me` | Bearer | Get own profile |
| `PATCH` | `/v1/me` | Bearer (users only) | Update display name |
| `DELETE` | `/v1/me` | Bearer (users only) | Request account deletion |
| `GET` | `/v1/me/export` | Bearer (users only) | Request data export |
| `GET` | `/.well-known/jwks.json` | None | Public signing keys |
| `GET` | `/health/live` | None | Liveness probe |
| `GET` | `/health/ready` | None | Readiness probe (Postgres + RabbitMQ) |

---

## Events

### Published (to RabbitMQ exchange `chalobhaage.events`)

| Event | Routing key | When | Payload |
|---|---|---|---|
| `account.created` | `account.created` | New user created | `{ user_id, provider }` |
| `account.merged` | `account.merged` | Merge succeeds | `{ merge_id, guest_id, user_id }` |
| `subject.deleted` | `subject.deleted` | Account deletion or guest expiry | `{ subject_id, subject_type }` |
| `subject.export.requested` | `subject.export.requested` | Export endpoint hit | `{ user_id, export_id }` |

### Consumed

| Event | Action |
|---|---|
| `premium.changed` | Update `users.premium` |
| `account.merge.acked` | Remove service from `merge_requests.pending_services`; set complete when empty |

All events use the envelope:
```json
{
  "event_id": "ev_<ulid>",
  "type": "account.created",
  "version": 1,
  "occurred_at": "2026-11-22T01:00:00Z",
  "producer": "identity-service",
  "trace_id": "...",
  "payload": {}
}
```

---

## Contract changes (ADDITION items)

These fields and events are **additions** to the shared service contract that other teams must be notified of:

1. **`sessions.family_id`** — groups rotated refresh tokens; reuse detection revokes the whole family.
2. **`merge_requests` table** — tracks per-service acknowledgement of a guest merge.
3. **`idempotency_keys` table** — 24-hour store for idempotent POST responses.
4. **Merge security rule** — `POST /v1/auth/signup` and `POST /v1/auth/login` with `merge_guest_id` require the caller to present the guest's own bearer token; `sub` must equal `merge_guest_id`.
5. **`subject.export.requested` event** — emitted when `GET /v1/me/export` is called.
6. **`account.merge.acked` event (consumed)** — downstream services ack their slice of the merge; identity marks the `merge_request` complete when `pending_services` is empty.
7. **`GET /.well-known/jwks.json`** — exposes the public signing key(s) for token verification by the gateway and other services.
8. **`GET /health/live` and `GET /health/ready`** — standard Kubernetes probes.

---

## Architecture notes

- **Transactional outbox**: every event is written to the `outbox` table _inside the same database transaction_ as the data change. A relay job publishes outbox rows to RabbitMQ and marks them `published_at`. At-least-once delivery is acceptable because all consumers are idempotent via `processed_events`.
- **Idempotency**: `POST` endpoints that create/merge/delete honour `Idempotency-Key` header. The key + scope + request hash is stored for 24 hours; a replay returns the original response.
- **Token rotation**: each `POST /v1/auth/refresh` invalidates the old refresh token and issues a new one. Presenting an already-used token revokes the entire session family and returns `REFRESH_TOKEN_REUSED`.
- **Soft delete + purge**: `DELETE /v1/me` sets `deleted_at`; a nightly job anonymises rows older than `DELETION_GRACE_DAYS`.

---

## Background jobs

| Job | Schedule | Description |
|---|---|---|
| Outbox relay | Every 1 s | Publish unpublished outbox rows to RabbitMQ |
| Guest expiry | Every hour | Expire overdue guests, emit `subject.deleted` |
| Session cleanup | Daily | Delete expired sessions |
| Deletion purge | Daily | Anonymise users past grace period |
| Idempotency cleanup | Daily | Remove keys older than 24 hours |

---

## Known limits & TODOs

- **Email verification** (OTP / magic link) — not implemented. `email_verified` is always `false` after email signup. Leave `TODO: email-verification`.
- **Password reset** — not implemented. Leave `TODO: password-reset`.
- **Rate limiting** — per-account login brute-force protection is implemented in-process (5 failures / 15 min). Gateway-level rate limiting is out of scope.
- **Key rotation** — JWKS serves a single key. When rotating, add the new key alongside the old one and update `JWT_KID`. Old tokens remain valid until they expire (15 min).
- **Apple private relay** — email may be absent; `email_verified` is `false` and display name is taken from the token only on first sign-up (Apple sends it once).
- **Premium logic** — `users.premium` is updated only via `premium.changed` event. Purchase logic is owned by another service.

---

## Open questions (Step 1)

> These will be cleared or answered before or during subsequent steps.

1. Should `/v1/auth/logout` accept a `device_id` alternative to `refresh_token`, to support "log out of this device" from a push-notification handler?
2. The `merge_requests.pending_services` default is `'{activity,wallet,progression,verification}'`. Should this be configurable via env or hardcoded? Adding or removing a service changes the merge completion condition.
3. For Apple sign-in with private relay: when the user revokes the app's permissions in iOS, Apple sends a server-to-server notification. Should identity-service consume it and delete/revoke, or is that handled upstream?
4. Is there a desired maximum body size other than 1 MB?
5. The spec says "5 failures in 15 minutes → 429 RATE_LIMITED". Should this counter be per email (even if the email doesn't exist), per IP, or per device?


---

## Load testing (k6)

Scripts live in [`load/`](./load): `guest-create.js`, `login.js`, `refresh.js`, and `me.js`.

Measured against the local Docker Compose stack (`identity-service` + PostgreSQL 16 + RabbitMQ 3, `15s` per script):

| Script | VUs | Requests | Throughput | Median | p95 | Failed | Threshold |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `load/guest-create.js` | 10 | 1,623 | 107.72 req/s | 87.63 ms | 137.55 ms | 0.00% | Pass (`p95 < 250 ms`) |
| `load/login.js` | 10 | 191 | 12.36 req/s | 726.78 ms | 1.27 s | 0.00% | Pass (`p95 < 1500 ms`) |
| `load/refresh.js` | 10 | 1,456 (`728` pairs) | 96.24 req/s (`48.12` iter/s) | 98.29 ms | 157.79 ms | 0.00% | Pass (`p95 < 250 ms`) |
| `load/me.js` | 20 | 3,185 | 208.97 req/s | 85.20 ms | 142.98 ms | 0.00% | Missed (`p95 < 100 ms`) |

**First bottleneck:** Argon2id password verification in `POST /v1/auth/login` (`12.36 req/s`, `726.78 ms` median, `1.27 s` p95 at 10 VUs) saturates CPU/libuv threads before Postgres or RabbitMQ. Secondarily, `GET /v1/me` hits `p95 = 142.98 ms` at 20 VUs because every request performs both EdDSA verification and a live Postgres read without read-through caching.
