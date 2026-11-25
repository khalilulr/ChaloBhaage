# ChaloBhaage – activity-service

> **Status:** Step 1 (skeleton) complete. APIs in Step 4–5.

## Quick start

```bash
# One command – starts Postgres 16, RabbitMQ 3, MinIO, and the service
docker compose up --build
```

| Service | URL |
|---|---|
| Activity API | http://localhost:3002/v1 |
| Swagger UI | http://localhost:3002/v1/docs |
| Liveness | http://localhost:3002/health/live |
| Readiness | http://localhost:3002/health/ready |
| Metrics (prom) | http://localhost:3002/metrics |
| RabbitMQ UI | http://localhost:15673 (guest / guest) |
| MinIO Console | http://localhost:9001 (minioadmin / minioadmin) |

## Local development (without Docker)

```bash
cp .env.example .env
# edit .env to point at your local Postgres / RabbitMQ / MinIO
npm install
npx prisma migrate deploy
npm run start:dev
```

## Database migrations

```bash
# Apply all pending migrations
npm run db:migrate

# Create a new migration (dev only)
npm run db:migrate:dev -- --name <migration_name>
```

## Tests

```bash
npm run test:unit        # Jest unit tests
npm run test:e2e         # Testcontainers integration tests (Step 3+)
npm run typecheck        # TypeScript strict check
npm run lint             # ESLint
```

## Architecture decisions

| Decision | Choice | Reason |
|---|---|---|
| Transactional outbox | Postgres table + relay | Guarantees at-least-once delivery without 2PC |
| Object storage | S3 / MinIO via `@aws-sdk/client-s3` | Pluggable: MinIO locally, S3 in prod |
| Track upload format | gzip-compressed JSON (`application/gzip`) | 5× smaller than plain JSON over mobile |
| Distance authority | Server (haversine) | Client GPS drift makes client values unreliable |
| Pagination | Keyset on `(started_at DESC, id DESC)` | O(1) regardless of dataset size |
| ID format | Prefixed ULID (`a_`, `ev_`) | Sortable, debuggable, no UUID collisions |
| State machine | Enum + explicit transition table | Prevents illegal transitions at the domain layer |
| Idempotency-Key | Must equal `client_run_id` | Single source of truth; prevents ghost duplicates |
| Port | 3002 | 3001 = identity-service (assumption; not in spec) |

## Contract changes (ADDITION / CHANGE / ASSUMPTION)

| Type | Field / behaviour | Notes |
|---|---|---|
| ASSUMPTION | Port 3002 | Spec does not assign a port to activity-service |
| ADDITION | `reported_distance_m` stored | Client distance kept for analytics cross-check |
| ADDITION | `avg_pace_s_per_km` computed server-side | Derived from server distance + duration |
| ADDITION | `estimated_coins` stub | `round(km × ESTIMATED_COINS_PER_KM)` for run/walk, 0 for treadmill |
| ADDITION | `current_streak_days` → null + TODO | Owned by progression-service |
| ASSUMPTION | Splits only for `run` | Walk and treadmill have no kilometre splits |
| ASSUMPTION | Treadmill has no track, no polyline | No GPS available on treadmill |

## Environment variables

See [.env.example](.env.example) for descriptions and defaults.
