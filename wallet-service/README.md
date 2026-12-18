# ChaloBhaage – wallet-service

> **Status:** Step 1 (Skeleton) complete. Awaiting review before Step 2 (Pure coin formula, baseline & hold domain).

Owns ChaloBhaage's append-only coin `ledger`, `balances`, activity review `holds`, coin formula configuration, shop catalogue & `purchases`, wallet aliases (`wallet_aliases`), and ledger reconciliation.

## Quick start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build -d
# Postgres 16 on localhost:5437, RabbitMQ on localhost:5675 (UI :15675), wallet-service on :3004
curl http://localhost:3004/health/ready
docker compose down -v
```

## Module structure

- `src/modules/ledger/` – Ledger & balances service/controllers (Step 3 / Step 5)
- `src/modules/holds/` – Activity review holds & expiry (Step 3 / Step 4)
- `src/modules/shop/` – Shop catalogue & atomic purchases (Step 3 / Step 5)
- `src/modules/events/` – Outbox relay & RabbitMQ event consumers (Step 4)
- `src/modules/jobs/` – Outbox relay, hold expiry, nightly reconciliation, processed-events cleanup (Step 4 / Step 6)
- `src/modules/health/` – `GET /health/live` & `GET /health/ready` (Postgres + RabbitMQ)
- `src/common/` – Validated env & `CoinConfigProvider`/`ShopConfigProvider`, JWT/Internal/Admin guards, ULIDs (`l_`, `h_`, `pu_`, `ev_`, `rc_`), Pino logger (with redaction), `prom-client` `/metrics`
- `prisma/` – `schema.prisma` + raw SQL `0001_init` (append-only `ledger` trigger with `wallet.allow_purge = 'on'`, CHECK constraints, partial unique index `purchases_owned_once`)
- `config/` – Versioned `coin-config.json` & `shop-config.json` + JSON Schemas
- `contracts/` – JSON Schemas for all 4 published & 7 consumed events

## Database migrations

```bash
npx prisma migrate deploy
npx prisma migrate status
npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --exit-code
```

Never edit an applied migration; create a new numbered folder (e.g. `0002_...`).

## Verification

```bash
npm run lint
npm run typecheck
npm run openapi:check
npm run test:unit
```

## Contract changes (ADDITION / CHANGE / ASSUMPTION)

| Type | Item | Notes |
|---|---|---|
| ASSUMPTION | Port `3004` | Assigned sequentially (`identity` `3001`, `activity` `3002`, `verification` `3003`, `wallet` `3004`) |
| ASSUMPTION | Admin auth headers | Uses `X-Internal-Token` + `X-Admin-Id` + `X-Admin-Role` (`support` \| `super_admin`) until `admin-service` exists |
| ASSUMPTION | Config providers | `FileCoinConfigProvider` loads `coin-config.json` (including `held_explanation`). Shop catalogue moved to PostgreSQL `shop_items` via migration `0003` (`shop-config.json` is seed-only and no longer read at runtime) |
| ASSUMPTION | Pro status resolution | Resolved once per request from the JWT `premium` claim (`subject.premium` via `JwtAuthGuard`), rather than querying `subscription-service` per request |
| ASSUMPTION | Consumable ownership aggregation | `GET /v1/shop/owned` aggregates consumables into a single row per `item_id` with remaining `quantity = purchases - consumable_usages` (hiding zero-quantity stacks) |
| ASSUMPTION | Streak freeze consumption hook | `progression-service` decrements `streaks.freezes_available` and calls `POST /internal/consumables/use` (`X-Internal-Token`) best-effort/idempotently to decrement wallet consumable stock and write `consumable_usages` audit rows |
| ADDITION | `ledger_status_history` | Append-only status log (`held`, `released`, `completed`, `reversed`) keeps `ledger` immutable while exposing held/reversed runs in `GET /v1/wallet/ledger` and excluding unspendable statuses from `balances` reconciliation |
| ADDITION | `PUT /v1/shop/owned/:item_id/equip` & `user_equipped` | Atomic per-category equip swap for owned non-consumable items |
| ADDITION | `/admin/shop/items` & `shop_item_audit_logs` | Admin CRUD with `support` vs `super_admin` guards (price and `is_pro_only` require `super_admin`) |
| ASSUMPTION | Hold expiry window | Default `HOLD_EXPIRY_DAYS=45` (`>= APPEAL_WINDOW_DAYS=14` + review buffer) forfeits unresolved held holds (`resolution='expired'`) |
| CHANGE | `ledger.owner_id` | Supports both `user` and `guest` IDs (`owner_type IN ('guest','user')`) |
| ADDITION | `ledger.meta`, `treadmill_verified`, `merge_transfer` | Stores coin calculation factors/admin note; dedicated reason values for treadmill and merge transfers |
| ADDITION | `purchases.item_type`, `purchases.idempotency_key` | Partial unique index `purchases_owned_once` allows repeat `streak_freeze` purchases while blocking duplicate cosmetics |
| ADDITION | `pace_baselines`, `owner_tiers`, `wallet_aliases`, `reconciliation_runs` | Local caches for speed factor, rank multiplier, guest-to-user alias routing, and nightly audit logs |
| ADDITION | `activity.flagged` validation | Requires `distance_m`, `duration_s`, `avg_pace_s_per_km`, `started_at`, `config_version` per root contract; invalid events dead-letter |
| ADDITION | `level.cleared.coin_reward` | Awaited from `progression-service` (Step 4+) |
| ADDITION | `shop.purchased` & `POST /internal/estimate` | Published for progression streak freezes; dry-run internal coin estimation for `activity-service` |
| ADDITION | `openapi.internal.json` | Separate Swagger spec for `/internal/*` and `/admin/*` |
