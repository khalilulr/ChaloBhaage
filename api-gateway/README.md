# ChaloBhaage – api-gateway

Stateless NestJS + `http-proxy` streaming API gateway for ChaloBhaage microservices (no database; serves a unified OpenAPI / Swagger UI at `/docs` and `/docs-json`).

## Quick start

```bash
cp .env.example .env
npm install
npm run build
npm start
```

Default listen port: **`3000`**.

## Key behavior

- **RS256 JWT verification**: verifies Bearer tokens against `IDENTITY_JWKS_URL` using `jose` with in-memory key caching and automatic refresh on unknown `kid`.
  - Protected routes require a valid token (`401 UNAUTHORIZED` in standard envelope).
  - Public routes do not require a token; invalid tokens on public routes are ignored, while valid tokens still populate verified user headers.
- **Header hygiene**: strips incoming `X-User-*`, `X-Internal-Token`, and `X-Admin-*` headers; injects `X-User-Id`, `X-User-Type`, `X-User-Premium`, and `X-Trace-Id`; forwards `Authorization` unchanged.
- **Zero-buffer streaming & byte caps**: NestJS body parsing is disabled (`bodyParser: false`). Bodies stream byte-for-byte (e.g. 5 MB gzip uploads) through a byte-counting `Transform` stream:
  - `6 MB` (`6,291,456` bytes) on `POST /v1/activities`
  - `64 KB` (`65,536` bytes) on all other routes (`413 PAYLOAD_TOO_LARGE`)
- **Blocked paths**: `/internal*`, `/admin*`, `/metrics*`, and path traversal are never proxied (`404 NOT_FOUND`). Subscription and store-purchase routes (`/v1/subscription*` and `/webhooks/google`) are gated behind `SUBSCRIPTIONS_ENABLED` (default `false`, returning `404 NOT_FOUND` at the gateway in v1). When `SUBSCRIPTIONS_ENABLED=true`, only the exact path `/webhooks/google` is allowed to `subscription`.
- **Rate limiting**: uses Redis (`REDIS_URL`) when configured (atomic Lua fixed-window), otherwise in-memory. Returns `429 RATE_LIMITED` with `Retry-After`. Set `TRUST_PROXY=true` behind a reverse proxy to derive per-IP rate-limit keys from the first value of `X-Forwarded-For` (default `false`, using socket remote address).
- **Timeouts & circuit breaker**: upstream timeout is `15 s` (`60 s` on `POST /v1/activities`, returning `504 UPSTREAM_TIMEOUT`). Per-upstream circuit breaker opens after `5` consecutive failures (`502 UPSTREAM_UNAVAILABLE`) and retries after `10 s`.
- **WebSocket proxy**: upgrades `/rooms/*` to `room` (`3006`), validating `?token=` RS256 JWT and applying header hygiene, rate limiting, and circuit breaking.
- **Access logs**: structured JSON logs containing only `method`, `route`, `status`, `duration_ms`, `user_id`, and `trace_id`.

## Route table (`src/config/route-table.ts`, first match wins)

| Method & Path | Upstream | Auth | Rate limit | Body cap | Timeout |
|---|---|---|---|---|---|
| `POST /v1/guests`, `* /v1/auth/*` | `identity` (3001) | public | 20/min per IP | 64 KB | 15 s |
| `* /v1/me`, `* /v1/me/export` | `identity` (3001) | token | 60/min per user | 64 KB | 15 s |
| `* /v1/me/profile`, `/v1/me/badges*`, `/v1/levels*`, `/v1/leaderboard`, `/v1/streak/*` | `progression` (3005) | token | 60/min per user | 64 KB | 15 s |
| `* /v1/me/level-access` | `verification` (3003) | token | 60/min per user | 64 KB | 15 s |
| `* /v1/appeals*`, `POST /v1/activities/{id}/appeal` | `verification` (3003) | token | 10/min per user | 64 KB | 15 s |
| `POST /v1/activities` | `activity` (3002) | token | 30/min per user | 6 MB | 60 s |
| `* /v1/activities*` | `activity` (3002) | token | 30/min per user | 64 KB | 15 s |
| `* /v1/wallet*`, `* /v1/shop*` | `wallet` (3004) | token | 60/min per user | 64 KB | 15 s |
| `GET /v1/rooms/by-code/*`, `POST /v1/rooms/{code}/join` | `room` (3006) | public | 10/min per IP | 64 KB | 15 s |
| `* /v1/rooms*` | `room` (3006) | token | 60/min per user | 64 KB | 15 s |
| `WS /rooms/*` | `room` (3006) | query token | 60/min per user | — | — |
| `* /v1/shares*` | `share` (3007) | token | 60/min per user | 64 KB | 15 s |
| `GET /s/*` | `share` (3007) | public | 120/min per IP | 64 KB | 15 s |
| `* /v1/subscription*` | `subscription` (3008) | token | 60/min per user | 64 KB | 15 s |
| `* /webhooks/google` (exact) | `subscription` (3008) | public | 60/min per IP | 64 KB | 15 s |
| `GET /v1/config` | `config` (3009) | public | 60/min per IP | 64 KB | 15 s |
| `* /v1/devices*`, `* /v1/notification-prefs` | `notification` (3010) | token | 60/min per user | 64 KB | 15 s |

Unlisted routes return `404 NOT_FOUND`.

## Health endpoints

- `GET /health/live` — liveness probe (`200`).
- `GET /health/ready` — verifies JWKS reachability and Redis (`PING` when `REDIS_URL` is set, or `in-memory` mode).
- `GET /health/services` — requires `X-Internal-Token` matching `INTERNAL_API_TOKEN`; calls `/health/ready` on every upstream service.

## Unified Swagger / OpenAPI docs

`api-gateway` serves a single merged OpenAPI 3.0 specification covering all public gateway routes across the 10 proxied upstream services plus the gateway's own health probes:

- **Swagger UI:** `GET /docs` (`http://localhost:3000/docs`)
- **Raw OpenAPI JSON:** `GET /docs-json` (`http://localhost:3000/docs-json`)
- **Admin Service note:** `admin-service` (`3011`) is **not** exposed through `api-gateway` (`/admin-api/*` returns `404` on port `3000`), so it is omitted from the gateway Swagger UI. Its static OpenAPI specification lives at [`admin-service/openapi.json`](../admin-service/openapi.json).

The gateway loads the pre-merged [`openapi.json`](./openapi.json) at startup (with `servers` configured dynamically from `GATEWAY_PUBLIC_URL`, `PUBLIC_BASE_URL`, or `http://localhost:<PORT>`), before the catch-all streaming proxy middleware, so proxied routes continue to stream untouched with `bodyParser: false`.

To regenerate and validate `api-gateway/openapi.json` after updating any upstream service spec:

```bash
npm run openapi:build           # merge static service specs (falls back to live /docs-json if a file is missing)
npm run openapi:build -- --live # prefer live /docs-json from running services when available
npm run openapi:check           # deterministic CI check: fails non-zero if api-gateway/openapi.json is stale
```

## Environment variables

See [`.env.example`](.env.example). Key proxy settings:

- `TRUST_PROXY` (default `false`): when `true`, per-IP rate limits use the first IP in `X-Forwarded-For` instead of the direct socket address.
- `SUBSCRIPTIONS_ENABLED` (default `false`): when `false`, blocks `/v1/subscription*` (`GET /v1/subscription`, `POST /v1/subscription/verify`, `POST /v1/subscription/restore`) and `/webhooks/google` at the gateway with `404 NOT_FOUND`. Set to `true` to enable subscription routes.

## Checks & tests

```bash
npm run lint
npm run typecheck
npm run build
npm test
```
