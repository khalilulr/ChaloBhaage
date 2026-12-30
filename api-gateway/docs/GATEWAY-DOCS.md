# ChaloBhaage API Gateway — Unified Swagger Docs Guide

The `api-gateway` serves a single Swagger UI covering every public HTTP endpoint routed through `http://localhost:3000`.

- **Live Swagger UI:** `http://localhost:3000/docs`
- **Raw OpenAPI 3.0 JSON:** `http://localhost:3000/docs-json`
- **Offline Static Docs:** [`docs/api-docs.html`](./api-docs.html) (open directly in any browser without running Docker or Node)

> **Note on `admin-service`:** `admin-service` (port `3011`) is internal-only and is **not** exposed through `api-gateway`. Its static specification is committed at [`admin-service/openapi.json`](../../admin-service/openapi.json).

---

## 1. Obtaining Tokens

### Guest Token (`POST /v1/guests`)

Call `POST http://localhost:3000/v1/guests` with a unique `device_id` (8–128 characters):

```json
{
  "device_id": "my-dev-device-001"
}
```

The response returns `data.guest_id`, `data.access_token` (RS256 JWT, 15 min TTL), and `data.refresh_token`.

### Signed-In User Token (`POST /v1/auth/signup` or `POST /v1/auth/login`)

Note: `scripts/seed-dev.ts` seeds only the internal admin account on `admin-service` (`3011`); there is no pre-seeded consumer user in `identity-service`. Register a dev user with `POST http://localhost:3000/v1/auth/signup`:

```json
{
  "provider": "email",
  "email": "dev.runner@chalobhaage.local",
  "password": "DevRunnerPass123!",
  "display_name": "Dev Runner"
}
```

If the email is already registered (`409`), log in via `POST http://localhost:3000/v1/auth/login`:

```json
{
  "provider": "email",
  "email": "dev.runner@chalobhaage.local",
  "password": "DevRunnerPass123!"
}
```

Both return `data.access_token` and `data.refresh_token`. Rotate tokens via `POST /v1/auth/refresh` (`{ "refresh_token": "..." }`) and revoke a session via `POST /v1/auth/logout` (`{ "refresh_token": "..." }` with `Authorization: Bearer <access_token>`).

---

## 2. Using **Authorize** in Swagger UI

1. Open `http://localhost:3000/docs`.
2. Click the **Authorize** button at the top right.
3. Paste your `access_token` into the **Value** field under `bearer (http, Bearer)` — do **not** include the `Bearer ` prefix (Swagger UI prepends it automatically).
4. Click **Authorize**, then **Close**.
5. Expand any endpoint, click **Try it out**, edit parameters/body, and click **Execute**.

---

## 3. Endpoints by Tag & Access Level

**Legend:**
- **Public:** No Bearer token required.
- **Guest or User:** Accepts either a guest JWT or a signed-in user JWT.
- **User Only:** Requires a signed-in user JWT (guest JWTs receive `403 ACCOUNT_REQUIRED` or `403 FORBIDDEN`).

| Tag | Method & Path | Access | Summary |
| --- | --- | --- | --- |
| `Identity` | `POST /v1/guests` | Public | Create or reuse a guest account |
| `Identity` | `POST /v1/auth/signup` | Public | Sign up (`email`, `google`, `apple`, optional `merge_guest_id`) |
| `Identity` | `POST /v1/auth/login` | Public | Log in (`email`, `google`, `apple`) |
| `Identity` | `POST /v1/auth/refresh` | Public | Rotate refresh token |
| `Identity` | `POST /v1/auth/logout` | Guest or User | Revoke session family |
| `Identity` | `GET /v1/me` | Guest or User | Get current user or guest profile |
| `Identity` | `PATCH /v1/me` | User Only | Update display name |
| `Identity` | `DELETE /v1/me` | User Only | Request account deletion |
| `Identity` | `GET /v1/me/export` | User Only | Request user data export |
| `Activity` | `POST /v1/activities` | Guest or User | Submit finished run, walk, or treadmill activity (up to 6 MB) |
| `Activity` | `GET /v1/activities/{id}` | Guest or User | Get single activity belonging to caller |
| `Activity` | `GET /v1/activities` | User Only | List activities with keyset pagination |
| `Activity` | `GET /v1/activities/summary` | User Only | Get verified activity summary |
| `Activity` | `DELETE /v1/activities/{id}` | User Only | Soft-delete activity and remove stored track |
| `Verification` | `GET /v1/me/level-access` | Guest or User | Check ranked level access status |
| `Verification` | `POST /v1/activities/{id}/appeal` | User Only | Submit appeal for a flagged activity |
| `Verification` | `GET /v1/appeals/{id}` | User Only | Get appeal status timeline |
| `Wallet` | `GET /v1/wallet` | Guest or User | Get coin balance, held amount, and recent ledger |
| `Wallet` | `GET /v1/wallet/ledger` | Guest or User | Paginate coin ledger (`cursor`, `limit`) |
| `Wallet` | `GET /v1/shop/items` | Guest or User | List available shop items |
| `Wallet` | `GET /v1/shop/owned` | Guest or User | List owned shop items |
| `Wallet` | `POST /v1/shop/purchase` | User Only | Purchase a shop item atomically |
| `Progression` | `GET /v1/me/profile` | User Only | Get level, Elo ratings/tiers, and run/walk stats |
| `Progression` | `GET /v1/levels` | User Only | List progression levels, states, and skip eligibility |
| `Progression` | `POST /v1/levels/skip` | User Only | Skip level(s) by spending coins |
| `Progression` | `GET /v1/me/badges` | User Only | Get earned and available badges |
| `Progression` | `PUT /v1/me/badges/featured` | User Only | Set up to 3 featured badges |
| `Progression` | `GET /v1/leaderboard` | User Only | Get top N users by Elo rating and caller rank |
| `Progression` | `POST /v1/streak/freeze` | User Only | Apply a streak freeze to a missed UTC day |
| `Room` | `GET /v1/rooms/by-code/{code}` | Public | Public room summary by share code |
| `Room` | `POST /v1/rooms/{code}/join` | Public / Guest / User | Join room (mints `guest_token` when unauthenticated) |
| `Room` | `POST /v1/rooms` | User Only | Create a multiplayer race room |
| `Room` | `GET /v1/rooms/{id}` | Guest or User (Member) | Get room lobby/state details |
| `Room` | `PATCH /v1/rooms/{id}` | User Only (Host) | Update room slots in lobby |
| `Room` | `DELETE /v1/rooms/{id}/members/{member_id}` | User Only (Host) | Remove a member in lobby |
| `Room` | `POST /v1/rooms/{id}/leave` | Guest or User (Member) | Leave room |
| `Room` | `POST /v1/rooms/{id}/start` | User Only (Host) | Start race countdown |
| `Room` | `POST /v1/rooms/{id}/finish` | Guest or User (Member) | Record finish and finalize room |
| `Room` | `GET /v1/rooms/{id}/results` | Guest or User (Member) | Get final race results |
| `Room` | `POST /v1/rooms/{id}/rematch` | User Only (Host) | Create rematch room |
| `Share` | `GET /s/{token}` | Public | Public HTML Open Graph share page |
| `Share` | `GET /s/{token}/image.png` | Public | Public rendered 1080x1350 PNG share card |
| `Share` | `GET /v1/shares` | User Only | List active share cards |
| `Share` | `POST /v1/shares` | User Only | Create and render a share card |
| `Share` | `DELETE /v1/shares/{id}` | User Only | Revoke share card and delete PNG |
| `Subscription` | `GET /v1/subscription` | User Only (`SUBSCRIPTIONS_ENABLED=true`) | Get subscription and premium status (`404` when flag is off in v1) |
| `Subscription` | `POST /v1/subscription/verify` | User Only (`SUBSCRIPTIONS_ENABLED=true`) | Verify store receipt token (`404` when flag is off in v1) |
| `Subscription` | `POST /v1/subscription/restore` | User Only (`SUBSCRIPTIONS_ENABLED=true`) | Restore caller's store purchases (`404` when flag is off in v1) |
| `Config` | `GET /v1/config` | Public | Get active published gameplay & shop config |
| `Notification` | `POST /v1/devices` | Guest or User | Register or reassign push device token |
| `Notification` | `DELETE /v1/devices/{token}` | Guest or User | Remove device token |
| `Notification` | `GET /v1/notification-prefs` | Guest or User | Get push notification preferences |
| `Notification` | `PUT /v1/notification-prefs` | Guest or User | Update push notification preferences |
| `Gateway` | `GET /health/live` | Public | Gateway liveness probe |
| `Gateway` | `GET /health/ready` | Public | Gateway readiness probe (JWKS + Redis) |

---

## 4. Regenerating & Checking Docs

Run these commands inside `api-gateway/`:

```bash
npm run openapi:build    # Rebuild api-gateway/openapi.json from upstream service specs
npm run docs:export      # Rebuild standalone offline api-gateway/docs/api-docs.html
npm run openapi:check    # Verify both openapi.json and docs/api-docs.html are up to date
```
