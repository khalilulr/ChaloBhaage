# ChaloBhaage – activity-service

> **Status:** Steps 1–6 complete (domain, persistence, upload, read/delete/internal endpoints, outbox relay, RabbitMQ consumers & contracts).

## Quick start

```bash
# Single service stack (Postgres 16, RabbitMQ 3, MinIO, activity-service)
docker compose --env-file .env.example up --build

# Or full identity + activity dev stack from repo root:
docker compose -f ../docker-compose.dev.yml up --build
```

| Service | URL |
|---|---|
| Activity API | http://localhost:3002/v1 |
| Internal API | http://localhost:3002/internal |
| Public OpenAPI / Swagger UI | http://localhost:3002/v1/docs (`openapi.json`) |
| Internal OpenAPI | `openapi.internal.json` |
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
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

## Database migrations

```bash
npm run db:migrate
npm run db:migrate:dev -- --name <migration_name>
```

## Tests & checks

```bash
npm run lint
npm run typecheck
npm run build
npm run openapi:check           # fails if openapi.json or openapi.internal.json is stale
npm run test:unit -- --coverage # unit + domain property tests + contract schema tests (>= 90% domain)
npm run test:integration        # Testcontainers Postgres + MinIO + RabbitMQ
npm run test:api                # Supertest API tests (Testcontainers Postgres + MinIO + JWKS)
npm run bench:processing        # 1,800 & 20,000-point CPU/event-loop benchmark
npm run e2e:identity-activity   # E2E flow against root docker-compose.dev.yml
```

## Architecture decisions

| Decision | Choice | Reason |
|---|---|---|
| Transactional outbox | Postgres table + relay (`FOR UPDATE SKIP LOCKED`, publisher confirms) | Guarantees at-least-once delivery without 2PC |
| Consumer deduplication & retries | `processed_events` (`runOnce`) + 4 TTL retry queues + `.dlq` after 5 attempts | Idempotent under redeliveries; invalid schemas go straight to DLQ |
| Object storage | S3 / MinIO via `@aws-sdk/client-s3` | Pluggable: MinIO locally, S3 in prod |
| Track upload & polyline | Streaming gunzip with byte caps; pre-decimate > 5,000 pts before Douglas-Peucker | Keeps 20k-point sync event-loop block < 100 ms while distance/splits/elevation use all points |
| Distance authority | Server (haversine, dropping `acc > 50 m`) | Client GPS drift makes client values unreliable |
| Pagination | HMAC-signed opaque keyset cursor on `(started_at DESC, id DESC)` | O(1) deterministic paging; rejects tampered cursors with `422` |
| ID format | Prefixed ULID (`a_`, `ev_`, `oc_`) | Sortable, debuggable, no collisions |

## Contract changes (ADDITION / CHANGE / ASSUMPTION)

| Type | Field / behaviour | Notes |
|---|---|---|
| ASSUMPTION | Port `3002` | `identity-service` uses `3001`; spec assigns no port to `activity-service` |
| ADDITION | `activities.owner_type` (`guest` \| `user`) | Populated from JWT `sub_type`; updated to `user` on `account.merged` |
| ADDITION | `activities.dropped_points` | Count of points accepted (0..1000 m) but excluded from distance (`acc > 50 m`) |
| ADDITION | `activities.point_count` | Total uploaded points stored for `GET /internal/activities/{id}` without downloading track |
| ADDITION | `object_cleanup` table | Queues S3 keys when `DELETE` or `subject.deleted` fails storage deletion |
| ADDITION | `reported_distance_m` stored | Client value kept alongside server-computed `distance_m` |
| ADDITION | `avg_pace_s_per_km` & `estimated_coins` (`ESTIMATED_TREADMILL_FACTOR=0.5`) | Stub coin estimator; TODO wallet-service owns authoritative formula |
| ADDITION | `current_streak_days` → `null` | Stubbed with TODO: owned by progression-service |
| ADDITION | `openapi.internal.json` | Separate internal OpenAPI spec for `/internal/activities/*` (`X-Internal-Token`) |
| ADDITION | `activities.mock_location` + `/internal/activities/{id}` `steps`, `device.mock_location` | Migration `0007_add_mock_location`; defaults to `false` if omitted on upload |
| ADDITION | `activity.submitted` enriched payload | Keeps `distance_m`, `track_ref`, `polyline` alongside `owner_type`, `computed_distance_m`, `reported_distance_m`, `steps`, `splits`, `point_count`, `dropped_points`, `source`, `room_id`, `device { model, app_version, mock_location }`, `track_available` |
| ASSUMPTION | `appeal.resolved` transitions | `overturned` sets `verified`; `upheld` sets `rejected` |
| ASSUMPTION | `route_url` & `splits` visibility | Returned only for `run`; `walk` & `treadmill` omit signed URLs and splits |
| CHANGE | `MAX_TRACK_POINTS=20000` + pre-decimation (`5000` pts) | Caps polyline latency (< 100 ms); full track still used for distance, splits, elevation |

## Environment variables

See [.env.example](.env.example) for descriptions and defaults.
