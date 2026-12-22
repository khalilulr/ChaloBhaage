-- Migration 0003: Ledger status history, hold-to-ledger link, DB-backed shop catalogue, equip state, consumable usages, admin audit logs

CREATE TABLE "ledger_status_history" (
  "id" TEXT NOT NULL,
  "ledger_id" TEXT NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('held', 'released', 'completed', 'reversed')),
  "reason" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "ledger_status_history_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ledger_status_history_ledger_id_fkey" FOREIGN KEY ("ledger_id") REFERENCES "ledger"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX "ledger_status_history_ledger_created_idx"
  ON "ledger_status_history" ("ledger_id", "created_at" DESC, "id" DESC);

CREATE TRIGGER trg_ledger_status_history_append_only
BEFORE UPDATE OR DELETE ON "ledger_status_history"
FOR EACH ROW
EXECUTE FUNCTION prevent_ledger_mutation();

ALTER TABLE "holds"
  ADD COLUMN "ledger_id" TEXT;

ALTER TABLE "holds"
  ADD CONSTRAINT "holds_ledger_id_fkey" FOREIGN KEY ("ledger_id") REFERENCES "ledger"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

CREATE INDEX "holds_ledger_id_idx" ON "holds" ("ledger_id");

-- Link existing released holds that already have a credited ledger entry
UPDATE "holds" h
SET "ledger_id" = l."id"
FROM "ledger" l
WHERE h."ledger_id" IS NULL
  AND h."state" = 'released'
  AND l."idempotency_key" = ('act:' || h."activity_id");

INSERT INTO "ledger_status_history" ("id", "ledger_id", "status", "reason", "created_at")
SELECT
  'lsh_rel_' || h."id",
  h."ledger_id",
  'released',
  COALESCE(h."resolution", 'verified'),
  COALESCE(h."resolved_at", h."created_at")
FROM "holds" h
WHERE h."ledger_id" IS NOT NULL
  AND h."state" = 'released'
  AND NOT EXISTS (
    SELECT 1 FROM "ledger_status_history" s
    WHERE s."ledger_id" = h."ledger_id" AND s."status" = 'released'
  );

-- Backfill existing held/forfeited holds (amount > 0) into ledger + append-only status history
INSERT INTO "ledger" ("id", "owner_id", "owner_type", "delta", "reason", "ref_id", "idempotency_key", "meta", "created_at")
SELECT
  'ld_bf_' || h."id",
  h."owner_id",
  COALESCE(h."owner_type", 'user'),
  h."amount",
  CASE
    WHEN h."activity_type" = 'walk' THEN 'walk_verified'
    WHEN h."activity_type" = 'treadmill' THEN 'treadmill_verified'
    ELSE 'run_verified'
  END,
  h."activity_id",
  'act:' || h."activity_id",
  jsonb_build_object('hold_id', h."id", 'backfilled', true),
  h."created_at"
FROM "holds" h
WHERE h."ledger_id" IS NULL
  AND h."state" IN ('held', 'forfeited')
  AND h."amount" > 0
ON CONFLICT ("idempotency_key") DO NOTHING;

UPDATE "holds" h
SET "ledger_id" = l."id"
FROM "ledger" l
WHERE h."ledger_id" IS NULL
  AND h."state" IN ('held', 'forfeited')
  AND l."idempotency_key" = ('act:' || h."activity_id");

INSERT INTO "ledger_status_history" ("id", "ledger_id", "status", "reason", "created_at")
SELECT
  'lsh_hld_' || h."id",
  h."ledger_id",
  'held',
  'activity_flagged',
  h."created_at"
FROM "holds" h
WHERE h."ledger_id" IS NOT NULL
  AND h."state" IN ('held', 'forfeited')
  AND NOT EXISTS (
    SELECT 1 FROM "ledger_status_history" s
    WHERE s."ledger_id" = h."ledger_id" AND s."status" = 'held'
  );

INSERT INTO "ledger_status_history" ("id", "ledger_id", "status", "reason", "created_at")
SELECT
  'lsh_rev_' || h."id",
  h."ledger_id",
  'reversed',
  COALESCE(h."resolution", 'forfeited'),
  COALESCE(h."resolved_at", now())
FROM "holds" h
WHERE h."ledger_id" IS NOT NULL
  AND h."state" = 'forfeited'
  AND NOT EXISTS (
    SELECT 1 FROM "ledger_status_history" s
    WHERE s."ledger_id" = h."ledger_id" AND s."status" = 'reversed'
  );

-- Shop catalogue (DB source of truth replacing config/shop-config.json)
CREATE TABLE "shop_items" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "category" TEXT NOT NULL CHECK ("category" IN ('card_theme', 'route_color', 'streak_freeze', 'other')),
  "price" INTEGER NOT NULL CHECK ("price" >= 0),
  "is_consumable" BOOLEAN NOT NULL DEFAULT false,
  "max_owned" INTEGER CHECK ("max_owned" IS NULL OR "max_owned" >= 1),
  "is_pro_only" BOOLEAN NOT NULL DEFAULT false,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "preview" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "available_from" TIMESTAMPTZ(6),
  "available_to" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "shop_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "shop_items_window_check" CHECK (
    "available_from" IS NULL OR "available_to" IS NULL OR "available_to" >= "available_from"
  )
);

CREATE INDEX "shop_items_active_sort_idx" ON "shop_items" ("is_active", "sort_order", "id");

-- One-time seed migration importing current config/shop-config.json items
INSERT INTO "shop_items" (
  "id",
  "name",
  "description",
  "category",
  "price",
  "is_consumable",
  "max_owned",
  "is_pro_only",
  "is_active",
  "sort_order",
  "preview"
)
VALUES
  (
    'theme_dusk',
    'Dusk',
    'Warm dusk gradient theme for your run share cards.',
    'card_theme',
    150,
    false,
    1,
    false,
    true,
    10,
    '{"icon_key":"card_theme_dusk","colors":["#2D1B4E","#F97316"]}'::jsonb
  ),
  (
    'route_amber',
    'Amber',
    'Amber route highlight color for your activity map.',
    'route_color',
    60,
    false,
    1,
    false,
    true,
    20,
    '{"icon_key":"route_color_amber","colors":["#F59E0B"]}'::jsonb
  ),
  (
    'streak_freeze',
    'Streak freeze',
    'Protects your active running streak for one missed day.',
    'streak_freeze',
    100,
    true,
    NULL,
    false,
    true,
    30,
    '{"icon_key":"streak_freeze","colors":["#38BDF8","#0284C7"]}'::jsonb
  )
ON CONFLICT ("id") DO NOTHING;

-- Drop hardcoded non-streak_freeze partial index; max_owned and is_consumable are enforced per item under lock
DROP INDEX IF EXISTS "purchases_owned_once";
CREATE INDEX IF NOT EXISTS "purchases_owner_item_idx" ON "purchases" ("owner_id", "item_id", "created_at" DESC);

CREATE TABLE "consumable_usages" (
  "id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "item_id" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" > 0),
  "ref_id" TEXT,
  "idempotency_key" TEXT NOT NULL,
  "reason" TEXT NOT NULL DEFAULT 'used',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "consumable_usages_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "consumable_usages_idempotency_key_key" UNIQUE ("idempotency_key"),
  CONSTRAINT "consumable_usages_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "shop_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX "consumable_usages_owner_item_idx"
  ON "consumable_usages" ("owner_id", "item_id", "created_at" DESC);

CREATE TABLE "user_equipped" (
  "user_id" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "item_id" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_equipped_pkey" PRIMARY KEY ("user_id", "category"),
  CONSTRAINT "user_equipped_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "shop_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX "user_equipped_item_id_idx" ON "user_equipped" ("item_id");

CREATE TABLE "shop_item_audit_logs" (
  "id" TEXT NOT NULL,
  "item_id" TEXT NOT NULL,
  "admin_id" TEXT NOT NULL,
  "admin_role" TEXT NOT NULL,
  "action" TEXT NOT NULL CHECK ("action" IN ('create', 'update')),
  "changes" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "shop_item_audit_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "shop_item_audit_logs_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "shop_items"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE INDEX "shop_item_audit_logs_item_created_idx"
  ON "shop_item_audit_logs" ("item_id", "created_at" DESC);
