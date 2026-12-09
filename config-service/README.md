# ChaloBhaage – config-service

Owns ChaloBhaage's versioned gameplay configuration (`config_versions`), section drafts (`config_drafts`), admin/system `audit_log`, transactional `outbox`, and `processed_events`.

## How to run

```bash
cp .env.example .env
docker compose up --build -d
# Postgres 16 on localhost:5439, RabbitMQ on localhost:5679 (UI :15679), config-service on :3009
curl http://localhost:3009/health/ready
docker compose down -v
```

Local development without Docker for the Node process:

```bash
npm install
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

## Verification

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit -- --coverage
npm run test:integration
```

## Environment variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3009` | HTTP listen port |
| `NODE_ENV` | No | `development` | Runtime environment (`development` \| `test` \| `production`) |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `DATABASE_URL` | Yes | — | PostgreSQL connection URI |
| `DB_POOL_MAX` | No | `20` | Prisma connection pool limit (`1..200`) |
| `RABBITMQ_URL` | Yes | — | RabbitMQ AMQP connection URI |
| `OUTBOX_POLL_INTERVAL_MS` | No | `1000` | Outbox relay poll interval (`50..60000`) |
| `OUTBOX_BATCH_SIZE` | No | `50` | Max outbox rows relayed per transaction (`1..500`) |
| `ANNOUNCE_POLL_INTERVAL_MS` | No | `5000` | Scheduled config announcement poll interval (`100..300000`) |
| `IDENTITY_JWKS_URL` | Yes | — | Identity service JWKS URL |
| `JWKS_COOLDOWN_MS` | No | `30000` | JWKS refresh cooldown (`1000..300000`) |
| `INTERNAL_API_TOKEN` | Yes | — | Shared secret for `X-Internal-Token` constant-time verification |

## Endpoints

### Public
- `GET /v1/config` — Active effective config (`effective_at <= now`, highest `version`): `version`, `coin_skip_ceiling`, `premium_only_last_levels`, `max_levels_per_skip`, `tie_window_m`, `disconnect_hold_s`, `shop_items`. Emits `ETag` and `Cache-Control: public, max-age=60`; returns `304 Not Modified` when `If-None-Match` matches.
- `GET /health/live` — Liveness probe.
- `GET /health/ready` — Readiness probe (Postgres + RabbitMQ).
- `GET /metrics` — Prometheus metrics (`config_http_requests_total`, `config_outbox_backlog`, `config_active_version`).

### Internal (`X-Internal-Token`)
- `GET /internal/config/snapshot` — Optional `?version=` query param; returns full snapshot only for effective versions (`effective_at <= now`).
- `GET /internal/config/version` — Latest effective version metadata (`version`, `effective_at`, `announced_at`).

### Admin (`X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role` in `config_admin | super_admin`)
- `GET /admin/config/draft` — Pending section drafts and merged snapshot preview.
- `PUT /admin/config/{section}` — Replace a draft section (`levels | settings | rank_tiers | badges | shop_items`), validated per section.
- `POST /admin/config/validate` — Validate merged draft snapshot against all snapshot rules.
- `POST /admin/config/publish` — `{ summary, effective_at? }` (`summary` 5..200 chars). Merges drafts, validates full snapshot, allocates sequential version under advisory lock, clears drafts, writes audit + outbox.
- `GET /admin/config/versions` — List all published and scheduled versions.
- `GET /admin/config/versions/{n}` — Fetch specific version including full snapshot.
- `POST /admin/config/rollback` — `{ version, summary }` (`summary` 5..200 chars). Publishes old version's snapshot as a new sequential version immediately.
- `GET /admin/audit` — Paginated audit log (`?limit=50&offset=0`, `limit` 1..200).

## Events

- **Published:** `config.published` ([`contracts/config.published.v1.json`](./contracts/config.published.v1.json)) to topic exchange `chalobhaage.events` with routing key `config.published`. Payload: `{ version, effective_at }`.
- Immediate publishes (`effective_at <= now`), seed v1, and rollbacks write the outbox row in the same transaction. Scheduled future versions (`effective_at > now`) are announced once by `AnnounceSchedulerService` when `effective_at` is reached.

## Assumptions

- `rank_tiers.min_rating` and `settings.rating.reference_pace_bands.up_to_m` require strictly ascending values.
- Default v1 shop item `type`/`name` values (`card_theme`/`Dusk`, `route_color`/`Amber`, `streak_freeze`/`Streak freeze`) match `wallet-service`, and `walk_tier_cap` defaults to `specialist`.
- Publishing consumes and clears `config_drafts` so published drafts do not leak onto subsequent versions or rollbacks.
- `outbox` includes `attempts` and `error` columns (matching `activity-service`) alongside `FOR UPDATE SKIP LOCKED` and RabbitMQ publisher confirms.
- Admin endpoints require `X-Internal-Token`, `X-Admin-Id`, and `X-Admin-Role` (`config_admin` or `super_admin`); missing headers return `401 UNAUTHENTICATED`, and disallowed roles return `403 ADMIN_ROLE_REQUIRED`.
- Public `GET /v1/config` sets `Cache-Control: public, max-age=60` and quoted version ETag (`"<version>"`).
