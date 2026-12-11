# ChaloBhaage – admin-service

Internal backend for the ChaloBhaage Admin Panel (port `3011`). This service is **never exposed on the public API gateway** and uses its own RS256 key pair, staff accounts, sessions, RBAC matrix, and audit log.

## Running Locally

```bash
cd admin-service
cp .env.example .env
npm install
npm run db:generate
npm run db:migrate
npm run start:dev
```

Generate a fresh RS256 key pair for production:

```bash
npm run keys:generate
```

### Verification Commands

```bash
npm run typecheck
npm run lint
npm run openapi:check
npm run test:unit -- --coverage
# Requires Docker (Testcontainers Postgres):
npm run test:api
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3011` | HTTP listen port |
| `NODE_ENV` | `development` | `development \| test \| production` |
| `LOG_LEVEL` | `info` | Pino log level |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `RABBITMQ_URL` | `amqp://guest:guest@localhost:5672` | RabbitMQ URL for outbox relay |
| `ADMIN_JWT_PRIVATE_KEY` | *(ephemeral in dev/test)* | RS256 PKCS#8 PEM private key (required in `production`) |
| `ADMIN_JWT_PUBLIC_KEY` | *(ephemeral in dev/test)* | RS256 SPKI PEM public key (required in `production`) |
| `ADMIN_JWT_KID` | `admin-kid-1` | Key ID published at `/.well-known/jwks.json` |
| `ADMIN_ACCESS_TOKEN_TTL_S` | `900` | Admin JWT TTL in seconds (15 min) |
| `ADMIN_REFRESH_TOKEN_TTL_DAYS` | `7` | Refresh session TTL in days |
| `SEED_ADMIN_EMAIL` | — | Seeds initial `super_admin` when `admins` table is empty |
| `SEED_ADMIN_PASSWORD` | — | Password for seeded `super_admin` (hashed with Argon2id) |
| `ARGON2_MEMORY_KIB` | `65536` | Argon2id memory cost (KiB) |
| `ARGON2_TIME_COST` | `3` | Argon2id iterations |
| `ARGON2_PARALLELISM` | `4` | Argon2id parallelism |
| `DOWNSTREAM_TIMEOUT_MS` | `10000` | Per-call downstream HTTP timeout (10 s) |
| `VERIFICATION_URL` / `VERIFICATION_TOKEN` | — | Verification service base URL & `X-Internal-Token` |
| `WALLET_URL` / `WALLET_TOKEN` | — | Wallet service base URL & `X-Internal-Token` |
| `PROGRESSION_URL` / `PROGRESSION_TOKEN` | — | Progression service base URL & `X-Internal-Token` |
| `SUBSCRIPTION_URL` / `SUBSCRIPTION_TOKEN` | — | Subscription service base URL & `X-Internal-Token` |
| `CONFIG_URL` / `CONFIG_TOKEN` | — | Config service base URL & `X-Internal-Token` |
| `ACTIVITY_URL` / `ACTIVITY_TOKEN` | — | Activity service base URL & `X-Internal-Token` |
| `MAX_TRACK_DOWNLOAD_BYTES` | `5242880` | Max compressed track download size (5 MB) |
| `MAX_TRACK_UNCOMPRESSED_BYTES` | `20971520` | Max gunzipped track size (20 MB) |

## Endpoints

Operational (unprefixed):
- `GET /health/live`
- `GET /health/ready`
- `GET /.well-known/jwks.json`

Admin API (`/admin-api`):
- `POST /admin-api/auth/login` — Argon2id login; locks account for 15 min after 5 consecutive failures
- `POST /admin-api/auth/refresh` — Rotating refresh token with reuse detection & family revocation
- `POST /admin-api/auth/logout` — Revokes refresh token family
- `GET /admin-api/me` — Current authenticated admin profile
- `GET /admin-api/overview` — Best-effort operational summary across verification, wallet, and config
- `GET /admin-api/staff`, `POST /admin-api/staff`, `POST /admin-api/staff/:id/deactivate` — Staff lifecycle (`super_admin` only; deactivation revokes all active sessions)
- `GET /admin-api/reviews`, `GET /admin-api/reviews/:assessment_id`, `POST /admin-api/reviews/:assessment_id/decision`
- `GET /admin-api/reviews/:assessment_id/route` — Fetches activity track, decodes safely, simplifies to `<= 500` `[lat, lng]` points
- `GET /admin-api/appeals`, `POST /admin-api/appeals/:id/decision`
- `GET /admin-api/users/:id` — Parallel best-effort aggregation (`risk_profile`, `wallet`, `progression`, `subscription`; failing services return `{ status: "unavailable" }`)
- `POST /admin-api/users/:id/unblock-levels`
- `POST /admin-api/users/:id/adjust-coins` — Forwards role header to `wallet-service`, which enforces the `support` cap
- `POST /admin-api/users/:id/grant-premium`, `POST /admin-api/users/:id/revoke-premium`
- `GET /admin-api/config/draft`, `PUT /admin-api/config/:section`, `POST /admin-api/config/validate`, `POST /admin-api/config/publish`, `GET /admin-api/config/versions`, `POST /admin-api/config/rollback`, `GET /admin-api/config/audit`
- `GET /admin-api/audit` — Paginated audit log filtered by `admin_id`, `route`, `target`, `method`, `from`, `to`

## Role Matrix

Authoritative function: `canAdminPerform(role, permission)` in [`src/domain/rbac/role-matrix.ts`](src/domain/rbac/role-matrix.ts).

| Capability | `reviewer` | `support` | `config_admin` | `super_admin` |
| --- | :---: | :---: | :---: | :---: |
| `GET /me`, `GET /overview` | Yes | Yes | Yes | Yes |
| Reviews & appeals (`list`, `detail`, `decision`) | Yes | No | No | Yes |
| `GET /reviews/:assessment_id/route` | Yes | No | No | Yes |
| `GET /users/:id`, `unblock-levels`, `adjust-coins` | No | Yes | No | Yes |
| `grant-premium`, `revoke-premium` | No | No | No | Yes |
| Config (`draft`, `section`, `validate`, `publish`, `versions`, `rollback`, `audit`) | No | No | Yes | Yes |
| Staff management (`GET/POST /staff`, `deactivate`) & `GET /audit` | No | No | No | Yes |

## Audit & Privacy Rules

- Every HTTP write (`POST`, `PUT`, `PATCH`, `DELETE`) and every sensitive read (`@AuditRead`: `GET /users/:id` profile/wallet aggregation and `GET /reviews/:assessment_id/route`) writes a row to `admin_audit` via `AuditInterceptor` (and on `403` denials via `RolesGuard`), including downstream error status codes.
- `sanitizeRequestSummary` strips tokens, passwords, secrets, authorization headers, and raw GPS coordinates, and truncates notes/strings to 200 characters.
- Pino logger redacts tokens, passwords, and coordinate fields (`lat`, `lng`, `points`, `track`, `route`, `coordinates`). `GET /reviews/:assessment_id/route` is the only endpoint returning route coordinates and never logs them.

## Assumptions

- **In-memory login lockout per instance:** Failed login attempts (lockout after 5 failures in 15 minutes) are tracked in-memory per `admin-service` instance to match the `admins` table schema without adding Redis or extra lock columns; multi-replica deployments should use sticky sessions or move lockout state to Redis/DB if global rate limiting is required.
- **Separate admin JWT & keys:** Admin access tokens carry `{ sub, role, type: 'admin' }` signed by `admin-service`'s own RS256 keypair. Any user/guest JWT from `identity-service` is rejected with `401 UNAUTHENTICATED`.
- **Overview role-scoping:** In `GET /admin-api/overview`, sections whose downstream service rejects the caller's role (for example `wallet` for `reviewer` or `config` for `support`) return `{ status: "unavailable" }` locally without sending an unauthorized role header downstream.
- **Downstream coin limit delegation:** `POST /admin-api/users/:id/adjust-coins` forwards `X-Admin-Role` to `wallet-service`, which enforces `support`'s adjustment limit and returns `403 ADMIN_ROLE_REQUIRED` if exceeded; `admin-service` passes the downstream error envelope through unchanged.
- **Contracts:** `admin-service` loads JSON Schemas from root `contracts/` via `ContractValidatorService` until service-specific events are added.
