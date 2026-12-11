# ChaloBhaage – room-service

Manages live and results-only race rooms, lobby slots and host controls, WebSocket race progress/standings/paths, final results and rankings, rematches, `race.finished` outbox publishing, `subject.deleted` anonymization, and daily room retention purges.

## Running Locally

```bash
cp .env.example .env
npm install
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

Swagger UI (non-production): `http://localhost:3006/docs`

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3006` | HTTP + WebSocket listen port |
| `NODE_ENV` | No | `development` | `development`, `test`, or `production` |
| `LOG_LEVEL` | No | `info` | Pino log level |
| `DATABASE_URL` | Yes | — | PostgreSQL 16 connection string |
| `DB_POOL_MAX` | No | `20` | Prisma connection pool limit (1–200) |
| `REDIS_URL` | Yes | — | Redis connection string (`redis://...`) |
| `RABBITMQ_URL` | Yes | — | RabbitMQ AMQP URI |
| `CONSUMER_PREFETCH` | No | `10` | RabbitMQ consumer channel prefetch |
| `OUTBOX_POLL_INTERVAL_MS` | No | `1000` | Outbox relay polling interval (ms) |
| `OUTBOX_BATCH_SIZE` | No | `50` | Outbox claim batch size |
| `IDENTITY_JWKS_URL` | Yes | — | Identity service JWKS URL |
| `IDENTITY_URL` | No | origin of `IDENTITY_JWKS_URL` | Identity base URL for `POST /v1/guests` |
| `IDENTITY_TIMEOUT_MS` | No | `5000` | Timeout for `POST /v1/guests` calls |
| `JWKS_COOLDOWN_MS` | No | `30000` | JWKS remote cache cooldown |
| `INTERNAL_API_TOKEN` | Yes | — | Shared secret for `/internal/*` endpoints |
| `PUBLIC_BASE_URL` | Prod | `http://localhost:3000` | Base URL for shareable `/r/{code}` links |
| `ROOM_NOTICE_VERSION` | No | `1` | Required `accepted_notice_version` on join |
| `ROOM_NOTICE_LINES` | No | built-in notice lines | JSON array or `\|`-separated notice lines |
| `DISCONNECT_HOLD_S` | No | `30` | Silence/disconnect hold window in seconds before marking member `left` (**production default: 30**) |
| `TIE_WINDOW_M` | No | `10` | Distance difference (`< 10 m`) treated as a tie |
| `ROOM_RETENTION_DAYS` | No | `30` | Daily purge retention window in days |

## REST Endpoints

- `POST /v1/rooms` (signed-in users only): create room (`mode`, `target_value`, `slots` 2–20); creator becomes host member.
- `GET /v1/rooms/by-code/{code}` (public): returns `mode`, `target_value`, `slots`, `joined`, `host_name`, `status`, `notice { version, lines }` without member data.
- `POST /v1/rooms/{code}/join` (user, guest, or unauthenticated): validates notice and case-insensitive unique name; without a token calls identity `POST /v1/guests` and returns `guest_token`.
- `GET /v1/rooms/{id}` (members only, `404` for others): full lobby/race state, `members`, `waiting_slots`, `can_start`, `live_mode_if_started_now`, `guest_count`.
- `PATCH /v1/rooms/{id}` (host, lobby only): update `slots` (never below `joined`).
- `DELETE /v1/rooms/{id}/members/{member_id}` (host, lobby only, not self): remove member.
- `POST /v1/rooms/{id}/leave` (member): leave room; hands over host to earliest active signed-in member.
- `POST /v1/rooms/{id}/start` (host, when `can_start`): sets `countdown`, `go_at = now + 5 s`, fixes `live_mode` (`live` iff all members are signed-in users, else `results_only`).
- `POST /v1/rooms/{id}/finish` (member): submits `{ activity_id, distance_m, duration_s }`; distance race finish time uses server-observed time from `go_at` when distance first reaches `target_value`.
- `GET /v1/rooms/{id}/results` (members only): ranked results (`rank`, `name`, `finish_s`, `distance_m`, `tied`, `left`, `award: 'WINNER' | null`).
- `POST /v1/rooms/{id}/rematch` (host, finished room only): creates a new room with identical `mode`, `target_value`, and `slots`.
- `GET /internal/rooms/{id}/results` (`X-Internal-Token`): internal results lookup for `share-service`.
- `GET /health/live`, `GET /health/ready`, `GET /metrics`.

## WebSocket Protocol

- `/rooms/{id}?token=<jwt>`: authenticates JWT and room membership (closes `4401` / `4403` with `error` frame on failure).
  - Client sends `{ type: 'progress', distance_m, t, lat?, lng?, points? }` or `{ type: 'heartbeat' }`.
  - Enforces max frame size `1024` bytes (`1009`) and max `10` messages/second (`1008`).
  - Ignores progress before `go_at` or after finish; never decreases distance; rejects speed jumps above `12 m/s` (non-fatal, counted).
  - Server sends `lobby`, `countdown` (`go_at`, `server_time`), `progress_ack` (runner's own distance echo), `standings` (only in `live` mode; fractions without coordinates), `member_state` (`left` / `active`), and `finished`.
- `/rooms/{id}/paths?token=<jwt>`: gated to `premium` signed-in users in `live` rooms; streams `path` messages of other members' routes (guests, non-premium users, and `results_only` rooms are refused with `4403`).
- Multi-instance fan-out runs over Redis pub/sub (`room:fanout`), with Redis keys (`room:{id}:state`, `:progress`, `:presence`, `:paths:{member_id}`) expired 24 hours after finish.

## Events & Background Jobs

- **Publishes** `race.finished` (`contracts/race.finished.v1.json`) via transactional `outbox` (`FOR UPDATE SKIP LOCKED`) to `chalobhaage.events`.
- **Consumes** `subject.deleted` (`contracts/subject.deleted.v1.json`) via `processed_events` (`runOnce`) with 5 TTL retry tiers and `.dlq`; replaces `name` with `'Deleted user'`, clears `subject_id` and `results.activity_id` in batches.
- **Daily cron jobs**: purges rooms older than `ROOM_RETENTION_DAYS` (30) and cleans up old `processed_events` under PostgreSQL advisory locks.

## Checks & OpenAPI

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit -- --coverage
TESTCONTAINERS_RYUK_DISABLED=true npx jest --testPathPattern=test/.*integration\.spec\.ts$ --runInBand
```

## Assumptions

- `IDENTITY_URL` falls back to `IDENTITY_BASE_URL` or the origin of `IDENTITY_JWKS_URL` if unset.
- `ROOM_NOTICE_LINES` accepts a JSON string array or `|`-delimited string and defaults to two built-in notice lines.
- `GET /v1/rooms/{id}` returns joined participants in `members` and open slots in `waiting_slots: [{ state: 'waiting' }]`.
- If the host leaves a `lobby` with no remaining signed-in user, the room is marked `cancelled`.
- Distance-race ties match equal integer `finish_s` for finishers; `TIE_WINDOW_M` (`< 10 m`) ties distances in `timed` mode and among non-finishers in `distance` mode.
- In `results_only` mode, `progress_ack` carries the runner's own distance echo; `standings` and `path` messages are never emitted.
- Client silence for `DISCONNECT_HOLD_S` (production default `30` s) is measured from the last accepted connection or application message (`progress`/`heartbeat`/`ping`).
- `DISCONNECT_HOLD_S` allows values down to `1` s in non-production configs so integration tests can verify timeout/reconnect behavior quickly.
- `HealthModule` queries Postgres, Redis, and RabbitMQ directly to avoid `@nestjs/terminus@10.3.0` missing `.d.ts` files while preserving the Terminus JSON response shape.
