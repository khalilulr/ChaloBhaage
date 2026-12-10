# ChaloBhaage – progression-service

NestJS (TypeScript strict) microservice managing ChaloBhaage user progression: levels, coin level-skip saga, run/walk ratings and tiers, badges, streaks, profile, and leaderboards.

- **Port:** `3005`
- **Database:** PostgreSQL 16 (Prisma Migrate)
- **Messaging:** RabbitMQ (`chalobhaage.events` topic exchange, transactional `outbox` + `processed_events`)

## Configuration & Resilience

- **Config Source of Truth:** The live configuration snapshot fetched from `config-service` (`GET ${CONFIG_SERVICE_URL}${CONFIG_SNAPSHOT_PATH}`, default `/internal/config/snapshot`, authenticated with `X-Internal-Token`) is the **source of truth**.
- **Fallback & Refresh:** On `config.published`, `progression-service` refreshes the snapshot and records `config_version` on progression decisions (`level_records`, `skips`, `ratings`, `rating_events`, `user_badges`). If `config-service` fails during a refresh, the last good snapshot is preserved. If `config-service` is unreachable at startup, the service loads the latest DB-cached snapshot or local fallback (`config/progression-config.json`), serves `/health/live`, and retries `config-service` in the background with short timeouts (`CONFIG_TIMEOUT_MS`).

## Endpoints

Public routes (`/v1/*`, `JwtAuthGuard` + `RegisteredUserGuard` — guests receive `403 ACCOUNT_REQUIRED`):

- `GET /v1/levels` — Returns `current_level`, `coin_skip_ceiling`, `levels_available`, per-level state (`cleared|skipped|current|locked`), `can_skip`, `skip_block_reason`, and a preview on `premium_only` levels for non-premium users.
- `POST /v1/levels/skip` — Required `Idempotency-Key` header; body `{ from_level, levels }`. Executes atomic saga with `wallet-service` (`POST /internal/debit`, `POST /internal/refund`).
- `GET /v1/me/profile` — Returns `current_level`, `levels_cleared`, `run` and `walk` ratings/tiers, `stats`, `streak`, and up to 3 `featured_badges`.
- `GET /v1/me/badges` — Returns `earned` and `available` badges with config requirements.
- `PUT /v1/me/badges/featured` — Sets up to 3 earned featured badges (`BADGE_NOT_EARNED` `422` if unearned).
- `GET /v1/leaderboard?type=run|walk&limit=20` — Top `N` entries by rating plus caller's rank via a `COUNT` query. **Privacy:** returns `user_id`, `rating`, `tier`, and `rank` only (no display names or PII).
- `POST /v1/streak/freeze` — Body `{ date }` (`YYYY-MM-DD` UTC). Applies a streak freeze to a missed day within the last 7 days with no verified activity (`freezes_available > 0`).

Internal & Operations routes:

- `GET /internal/users/:id/progress` (`X-Internal-Token` required) — Internal user progression summary.
- `GET /health/live`, `GET /health/ready`, `GET /metrics` — Health probes and Prometheus metrics.

## Events

- **Consumed:** `activity.verified`, `race.finished`, `premium.changed`, `user.levels_blocked.changed`, `shop.purchased`, `config.published`, `account.merged`, `subject.deleted`.
- **Published (via transactional outbox):** `level.cleared`, `level.skipped`, `rank.changed`, `badge.awarded`, `account.merge.acked`.

## Assumptions

- **Config-service HTTP protocol:** `GET ${CONFIG_SERVICE_URL}/internal/config/snapshot` with `X-Internal-Token` returns either `{ data: <snapshot>, error: null }` or the raw snapshot JSON matching `config/progression-config.schema.json`.
- **Local config file:** `config/progression-config.json` is only a startup fallback/template when `config-service` and DB cache are unavailable.
- **Non-skippable level error:** Skipping a level within `coin_skip_ceiling` with `skippable: false` returns `VALIDATION_FAILED` (`422`), and `GET /v1/levels` reports `skip_block_reason: 'NOT_SKIPPABLE'`.
- **Races & stats:** `race.finished` updates `'run'` ratings (pairwise Elo among signed-in members normalized by `N - 1`, ties count `0.5`) and `user_stats.races_finished` / `race_wins` (`rank === 1`). `activity.verified` updates `user_stats` (`total_km`, `runs`, `walks`, `longest_run_m`, `best_km_s`), ratings, and streaks for verified `'run'` and `'walk'` activities (not `'treadmill'`).
- **Leaderboard privacy:** `GET /v1/leaderboard` exposes `user_id`, `rating`, `tier`, and `rank` only (no names).
- **Env aliases:** `WALLET_URL`/`WALLET_TOKEN` and `VERIFICATION_URL`/`VERIFICATION_TOKEN` also accept `WALLET_SERVICE_URL`/`VERIFICATION_SERVICE_URL` and `INTERNAL_API_TOKEN`.

## Commands

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit -- --coverage
```
