# ChaloBhaage – share-service

Generates, stores, and serves `1080x1350` PNG share cards, privacy-safe route previews, and Open Graph preview pages for verified runs and finished races.

## Architecture & Privacy Rules

- **Server-Driven Config & Themes**: `share_configs` and `share_themes` tables drive card dimensions, default toggles, expiry (`expires_after_days`), route trimming/jitter (`route_trim_m`, `route_jitter_ratio`, `route_max_points`), and available themes (`chalk` free, `dusk` synced with `wallet-service` `shop_items`/`owned` ownership).
- **Theme Snapshot Isolation**: Each created card snapshots its resolved `theme_colors` (`background`, `surface`, `border`, `text`, `muted_text`, `accent`, `route_stroke`) so deactivating or repricing a theme or shop item never breaks existing cards.
- **Route Privacy (Trim + Normalize + Random Offset)**: Decodes precision-5 polylines, trims start and end by configured `route_trim_m` (150 m default), downsamples, strips Earth coordinates/origin into normalized `0..1` points, and applies per-card CSPRNG random offset/jitter so repeated cards never leak identical start/end positions. Never renders map tiles, external images, street names, precise time-of-day (`YYYY-MM-DD` date only), or owner user IDs/emails.
- **Public Unavailable Page (`410` / `404`)**: Revoked, expired, and disabled tokens return HTTP `410 GONE` with a neutral `"This share card is no longer available."` HTML page (`noindex, nofollow`, `Cache-Control: private, no-store`) without confirming ownership; unknown tokens return `404 NOT_FOUND` with the same neutral HTML. Active pages/images use `Cache-Control: public, no-cache, must-revalidate` so revocations take effect immediately.

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/v1/share-cards/config` | Token (user or guest) | Returns DB-backed active themes (live Wallet shop prices), toggle defaults, card dimensions, and `public_base_url`. |
| `GET` | `/v1/share-cards/eligibility` | User JWT | Server-side eligibility check + privacy-safe preview & available toggles (`?activity_id=` or `?room_id=`). |
| `GET` | `/v1/share-cards` | User JWT | Paginated list of caller's share cards (`?limit=20&cursor=&status=`), hiding revoked by default. |
| `POST` | `/v1/share-cards` | User JWT + `Idempotency-Key` | Server-validated, rate-limited share card creation with idempotent replay (`200`) and active activity+options deduplication (`200 existing: true`). |
| `DELETE` | `/v1/share-cards/:id` | User JWT | Owner-only idempotent revoke (`200`); deletes stored PNG and returns `410` immediately on public URLs. Returns `404` for another user's card; idempotent success on already-revoked or missing own ID. |
| `POST` | `/v1/shares` | User JWT | Legacy share creation endpoint (kept for backward compatibility). |
| `GET` | `/v1/shares` | User JWT | Legacy list of active shares. |
| `DELETE` | `/v1/shares/:id` | User JWT | Legacy owner-only revoke (`204`). |
| `GET` | `/s/:token` | Public (IP rate-limited) | `200` Open Graph HTML (`og:*` / `twitter:*`) or neutral `410`/`404` unavailable HTML with `noindex`. |
| `GET` | `/s/:token/image.png` | Public (IP rate-limited) | `200` PNG stream (`image/png`) or `410`/`404` JSON with `Cache-Control: private, no-store`. |
| `GET` | `/health/live`, `/health/ready` | Public | Liveness & readiness probes (PostgreSQL + RabbitMQ). |

## Events Consumed (`chalobhaage.events`)

- **`subject.deleted` (v1)**: Batch-purges S3 objects and `shares` rows for `payload.subject_id` (idempotent).
- **`activity.flagged` (v1)**: Marks active `run` share cards for `payload.activity_id` as `disabled` and deletes stored PNGs.
- **`appeal.resolved` (v1)**: When `payload.outcome === 'upheld'`, marks active `run` share cards for `payload.activity_id` as `disabled` and deletes stored PNGs.

## Environment Variables

- Optional `WALLET_URL` (defaults to `http://wallet-service:3004`) and `WALLET_INTERNAL_TOKEN` (defaults to `INTERNAL_API_TOKEN`) are used when themes require Wallet ownership lookup.
- Rate limits & expiry scheduler: `CREATE_RATE_LIMIT_MAX` (`20`), `CREATE_RATE_LIMIT_WINDOW_MS` (`60000`), `PUBLIC_RATE_LIMIT_MAX` (`120`), `PUBLIC_RATE_LIMIT_WINDOW_MS` (`60000`), `EXPIRY_JOB_INTERVAL_MS` (`300000`).

## Checks & Seeds

```bash
cd share-service
npm ci
npx prisma generate
npx prisma migrate deploy
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit
npm run test:integration
npx ts-node scripts/seed-dev.ts
```

## Assumptions

- `GET /internal/activities/:id` (from `activity-service`) exposes `route_polyline`, `coins_awarded`, and `deleted_at` additively; `GET /internal/shop/items` and `GET /internal/shop/owned` (from `wallet-service`) use the shared `shop_items`, `purchases`, and `user_equipped` source of truth.
- `RoomClient` treats `HTTP 409 ROOM_NOT_FINISHED` as a non-finished state (`not_verified`) instead of `503 SERVICE_UNAVAILABLE`.
- Display name on run share cards is omitted unless explicitly permitted (`Room` podium entries use room display nicknames truncated to 18 characters with no `subject_id`).
- `DELETE /v1/share-cards/:id` returns `404` when an existing row belongs to another user and idempotent `200` when missing or already revoked.
