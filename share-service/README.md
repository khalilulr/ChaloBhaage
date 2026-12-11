# ChaloBhaage – share-service

Generates, stores, and serves `1080x1350` PNG share cards and Open Graph preview pages for verified runs and finished races.

## Architecture & Renderer Rules

- **Canvas & Palette**: `1080x1350` PNG rendered from an SVG template via `sharp`, with chalk background `#F1EDE4`, primary text `#17191B`, and accent `#FF5B1F`.
- **Route Drawing**: Decodes precision-5 Google Encoded Polylines (`route_polyline`) and projects them uniformly to fit the route frame as a thick black line (`#000000`). Empty or single-point routes render cleanly without `NaN` values.
- **Privacy (No Maps or Coordinates)**: Never renders map tiles, external image URLs, street/location names, or raw geographic coordinates (`lat`, `lng`, `latitude`, `longitude`) in either the SVG/PNG card or the public HTML page.
- **Include Gating**: Only renders sections explicitly permitted in `include` (`route`, `pace`, `coins`, `podium`). Unknown `include` values and unsupported themes are rejected with `422 VALIDATION_FAILED`.
- **Atomicity**: Render failures return `502 RENDER_FAILED` and create neither an S3 object nor a DB row. If the DB insert fails after S3 upload, the uploaded object is deleted.
- **Storage**: Private S3/MinIO bucket `chalobhaage-cards` (`cards/{yyyy}/{mm}/{share_id}.png`).

## Endpoints

Authenticated endpoints require `Authorization: Bearer <RS256 JWT>` and a registered user account (`sub_type === 'user'`; guests are rejected with `403 ACCOUNT_REQUIRED`).

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `POST` | `/v1/shares` | User JWT | Validates run ownership/verified status or finished race membership, renders PNG, stores in S3, persists row; returns `{ share_id, url, image_url }`. |
| `GET` | `/v1/shares` | User JWT | Lists active (non-revoked) share cards owned by the caller. |
| `DELETE` | `/v1/shares/:id` | User JWT | Owner-only idempotent revoke (`204`): deletes the S3 PNG object and sets `revoked_at`. |
| `GET` | `/s/:token` | Public | Returns HTML with Open Graph (`og:*`) and Twitter card tags pointing to the PNG image (no maps or coordinates). Unknown or revoked tokens return `404` with `Cache-Control: private, no-store`. |
| `GET` | `/s/:token/image.png` | Public | Streams the PNG binary (`image/png`). Unknown or revoked tokens return `404` with `Cache-Control: private, no-store`. |
| `GET` | `/health/live` | Public | Liveness probe. |
| `GET` | `/health/ready` | Public | Readiness probe (PostgreSQL + RabbitMQ). |
| `GET` | `/metrics` | Public | Prometheus metrics (`share_*`). |

## Public Page & Image Behavior

- Active share (`revoked_at IS NULL`):
  - `GET /s/{token}` returns `200 text/html` (`Cache-Control: public, max-age=60`) with Open Graph metadata and an `<img>` pointing to `/s/{token}/image.png`.
  - `GET /s/{token}/image.png` streams `200 image/png` (`Cache-Control: public, max-age=300`) from the private S3/MinIO bucket.
- Revoked or unknown token:
  - Both `GET /s/{token}` and `GET /s/{token}/image.png` return `404 NOT_FOUND` with `Cache-Control: private, no-store`.

## Events Consumed

- **`subject.deleted` (v1)** on exchange `chalobhaage.events` (queue `share.subject.deleted`, 5 TTL retry tiers + DLQ `share.subject.deleted.dlq`):
  - Validated against `contracts/subject.deleted.v1.json`.
  - Deduplicated via `processed_events` and deletes all shares and stored PNG images belonging to `payload.subject_id` in bounded batches (`PURGE_BATCH_SIZE`); safe to repeat.

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3007` | HTTP listen port |
| `NODE_ENV` | No | `development` | Runtime environment (`development`, `test`, `production`) |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `DATABASE_URL` | Yes | — | PostgreSQL connection URL |
| `DB_POOL_MAX` | No | `20` | Prisma connection pool limit |
| `RABBITMQ_URL` | Yes | — | RabbitMQ AMQP URL |
| `IDENTITY_JWKS_URL` | Yes | — | JWKS URL for RS256 JWT verification |
| `JWKS_COOLDOWN_MS` | No | `30000` | JWKS refresh cooldown (ms) |
| `INTERNAL_API_TOKEN` | Yes | — | Shared `X-Internal-Token` for internal peer calls |
| `ACTIVITY_URL` | Yes | — | Base URL for `activity-service` |
| `ROOM_URL` | Yes | — | Base URL for `room-service` |
| `PUBLIC_BASE_URL` | No (Prod: Yes) | `http://localhost:3007` | Public base URL used in `url` and `image_url` |
| `UPSTREAM_TIMEOUT_MS` | No | `5000` | Timeout (ms) for activity/room HTTP requests |
| `S3_ENDPOINT` | No | — | Custom S3/MinIO endpoint (path-style enabled when set) |
| `S3_REGION` | No | `us-east-1` | S3 region |
| `S3_BUCKET` | No | `chalobhaage-cards` | Private S3/MinIO bucket for PNG cards |
| `S3_ACCESS_KEY` | Prod: Yes | `minioadmin` | S3 access key |
| `S3_SECRET_KEY` | Prod: Yes | `minioadmin` | S3 secret key |
| `S3_TIMEOUT_MS` | No | `5000` | Timeout (ms) for S3 commands |
| `CONSUMER_PREFETCH` | No | `10` | RabbitMQ consumer prefetch count |
| `OUTBOX_POLL_INTERVAL_MS` | No | `1000` | Outbox relay polling interval (ms) |
| `OUTBOX_BATCH_SIZE` | No | `50` | Max outbox rows claimed per batch |
| `PURGE_BATCH_SIZE` | No | `100` | Batch size for `subject.deleted` purge |
| `RETRY_DELAYS_MS` | No | `1000,5000,15000,60000,60000` | Retry queue TTL schedule (ms) |

## How to Run

```bash
cd share-service
npm install
npm run db:generate
npm run db:migrate
npm run build
npm start
```

Development and checks:

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit
npm run test:integration
```

## Assumptions

- `NOT_SHAREABLE` (unverified run, unfinished race, or member who left early) returns HTTP `422` (`Unprocessable Entity`).
- Non-owner access (sharing another user's activity, non-member of a race, or revoking another user's share) returns HTTP `404 NOT_FOUND` to avoid leaking resource existence.
- `ActivityClient` and `RoomClient` unwrap both ChaloBhaage `{ data, error }` envelopes and flat JSON payloads.
- `route_polyline` uses precision-5 Google Encoded Polyline format, and `route_polyline` / `coins_awarded` are treated as optional on internal activity/room responses.
- Card titles truncate at 24 characters and podium display names truncate at 18 characters with `...`.
