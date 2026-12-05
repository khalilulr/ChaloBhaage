# ChaloBhaage – verification-service

> **Status:** Step 1 complete (skeleton, schema & migrations, validated config & risk config schema, mock activity-service, Docker Compose stack, OpenAPI generation, Prometheus `/metrics`, `/health/live`, `/health/ready`).

Anti-cheat verification microservice for ChaloBhaage. Owns `verification_db`, evaluates submitted runs/walks/treadmill sessions via an explainable deterministic risk engine, runs human reviews and appeals, and manages suspicious-run level blocks.

## Quick start (one command)

```bash
docker compose --env-file .env.example up --build
```

| Service | URL |
|---|---|
| Verification API (`/v1`) | http://localhost:3003/v1 |
| Public OpenAPI / Swagger UI | http://localhost:3003/v1/docs (`openapi.json`) |
| Internal & Admin OpenAPI | `openapi.internal.json` |
| Liveness probe | http://localhost:3003/health/live |
| Readiness probe (Postgres + RabbitMQ) | http://localhost:3003/health/ready |
| Prometheus metrics | http://localhost:3003/metrics |
| RabbitMQ Management UI | http://localhost:15674 (`guest` / `guest`) |
| PostgreSQL 16 (`verification_db`) | `localhost:5435` (`verification` / `verification_pass`) |

## Local development (without Docker)

```bash
cp .env.example .env
# adjust DATABASE_URL / RABBITMQ_URL as needed
npm install
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

## Checks & scripts

```bash
npm run lint
npm run typecheck
npm run build
npm run openapi:generate
npm run openapi:check
npm test
```

## Architecture & Module Layout

- `src/common/config/` – Fail-fast startup env validation (`validateEnv`), `RiskConfigProvider` (`FileRiskConfigProvider` + Ajv validation against `config/risk-config.schema.json`; `TODO` for future `config-service`).
- `src/common/guards/` – `JwtAuthGuard` (RS256 via `identity-service` JWKS), `InternalTokenGuard` (SHA-256 constant-time `X-Internal-Token`), `AdminGuard` (`X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role`).
- `src/common/logger/` – Pino JSON logger redacting `coordinates`, `track`, `points`, `lat`, `lng`, `authorization`, `token`, `reason`, and `note`.
- `src/common/metrics/` – `prom-client` metrics registry exposed at `GET /metrics`.
- `src/modules/` – `assessments`, `reviews`, `appeals`, `counters`, `events`, `jobs`, `health`.
- `prisma/` – Schema and raw SQL `0001_init` migration matching `verification_db` DDL (partial indexes and `CHECK` constraints).
- `contracts/` – JSON Schemas for consumed (`activity.submitted.v1.json`, `account.merged.v1.json`, `subject.deleted.v1.json`) and published events.

## Assumptions (Step 1)

1. **Admin auth headers:** Admin endpoints use `X-Internal-Token` plus `X-Admin-Id` and `X-Admin-Role` (`reviewer`, `support`, `super_admin`) until `admin-service` integration is built.
2. **`levels_block_events` table:** Added per Section 5 schema note as an immutable audit trail for level block changes.
3. **Daily block expiry counter reset:** When a `blocked_until` expires, the block clears and `confirmed_count` resets to `0`.
4. **Account merge baseline conflict:** When merging a guest with an existing user baseline of the same `type`, the user's baseline is retained and weekly values rebuilt.
5. **`activity.submitted` contract reconciliation:** `contracts/activity.submitted.v1.json` matches `activity-service`'s enriched additive schema (`owner_type`, `computed_distance_m`, `reported_distance_m`, `steps`, `splits`, `point_count`, `dropped_points`, `source`, `room_id`, `device { model, app_version, mock_location }`, `track_available`, alongside `distance_m`, `track_ref`, `polyline`). Optional fields fallback safely if omitted.

## Contract changes (ADDITION / CHANGE)

- **`activity.flagged.v1.json` (ADDITION):** Added `started_at`, `distance_m`, `duration_s`, and `avg_pace_s_per_km` to payload so downstream consumers (`wallet-service`) can apply daily caps consistently.
- **`activity.submitted.v1.json` (SYNCED):** Synced with `activity-service/contracts/activity.submitted.v1.json` enriched schema.
- **`config/risk-config.json` & `config/risk-config.schema.json` (ADDITION):** Added `detector_params` block holding all detector-specific tuning bounds and cadence table so zero magic numbers exist in detector code.

