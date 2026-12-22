# Next-Phase Contract Design Note: Wallet & Share Cards

Status: **Proposed design (not implemented in this phase)**  
Target base URL: `http://localhost:3000/v1` (routed through `api-gateway`, registered users only unless noted).

---

## 1. Wallet & Rewards Shop (`wallet-service`)

### `GET /v1/wallet`
Returns the caller's current coin balance and recent summary.
```json
{
  "data": {
    "balance": 450,
    "lifetimeEarned": 1200,
    "lifetimeSpent": 750,
    "currency": "coins",
    "updatedAt": "2026-12-18T10:00:00.000Z"
  },
  "error": null
}
```

### `GET /v1/wallet/transactions?cursor=<opaque>&limit=20&type=credit|debit`
Keyset-paginated coin ledger (`limit` default `20`, max `50`, ordered `created_at DESC, id DESC`).
```json
{
  "data": {
    "items": [
      {
        "id": "wl_01J...",
        "type": "credit",
        "amount": 50,
        "balanceAfter": 450,
        "reason": "level_cleared",
        "refType": "level",
        "refId": "level_3",
        "title": "Level 3 Cleared",
        "createdAt": "2026-12-18T09:15:00.000Z"
      }
    ],
    "nextCursor": "eyJjcmVhdGVkQXQiOi...",
    "hasMore": true
  },
  "error": null
}
```

### `GET /v1/shop/items`
Catalog driven by `config-service` (`shop_items`) merged with caller ownership/consumable counts.
```json
{
  "data": {
    "balance": 450,
    "items": [
      {
        "id": "streak_freeze",
        "type": "streak_freeze",
        "name": "Streak Freeze",
        "description": "Protect your streak for 1 missed day",
        "price": 100,
        "consumable": true,
        "owned": false,
        "quantityOwned": 1,
        "canAfford": true
      }
    ]
  },
  "error": null
}
```

### `POST /v1/shop/purchase`
Requires `Idempotency-Key` header. Body: `{ "itemId": "streak_freeze", "quantity": 1 }`.
- Atomic debit in `wallet_db` ledger + outbox `shop.purchased` event; replays idempotently on repeat key.
- Errors: `402 INSUFFICIENT_COINS`, `404 ITEM_NOT_FOUND`, `409 ALREADY_OWNED` (non-consumables), `422 IDEMPOTENCY_KEY_REQUIRED`.
```json
{
  "data": {
    "purchaseId": "sp_01J...",
    "itemId": "streak_freeze",
    "amountDebited": 100,
    "newBalance": 350,
    "replayed": false
  },
  "error": null
}
```

---

## 2. Share Cards (`share-service`)

### `GET /v1/shares?cursor=<opaque>&limit=20`
Lists active share cards owned by the authenticated user (excludes revoked cards).
```json
{
  "data": {
    "items": [
      {
        "id": "sh_01J...",
        "targetType": "activity",
        "targetId": "a_01J...",
        "templateId": "theme_dusk",
        "imageUrl": "https://cdn.chalobhaage.in/shares/sh_01J....png",
        "shareUrl": "https://chalobhaage.in/s/abc123XY",
        "createdAt": "2026-12-18T09:30:00.000Z"
      }
    ],
    "nextCursor": null,
    "hasMore": false
  },
  "error": null
}
```

### `POST /v1/shares`
Generates/renders a PNG card for a **verified** activity or **finished** race. Body:
`{ "targetType": "activity" | "race", "targetId": "a_01J...", "templateId": "theme_dusk", "routeColorId": "route_amber" }`
- Validates ownership/membership, target completion/verification (`422 NOT_SHAREABLE` if pending/flagged), and shop entitlement for paid themes (`403 ITEM_NOT_OWNED`).
- Returns `201` with `{ id, imageUrl, shareUrl, templateId, createdAt }`.

### `GET /s/:shortCode` (Public) and `DELETE /v1/shares/:id` (Authenticated Owner)
- `GET /s/:shortCode`: public OpenGraph landing/redirect page (`title`, stats preview, card PNG, deep link `chalobhaage://...`), `404` if revoked/expired.
- `DELETE /v1/shares/:id`: idempotent soft-revoke + S3 PNG delete (`204 No Content`).
