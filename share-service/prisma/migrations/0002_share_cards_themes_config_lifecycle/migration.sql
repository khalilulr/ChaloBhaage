-- ChaloBhaage share-service: server-driven share cards, admin themes & config, lifecycle, idempotency

CREATE TABLE "share_themes" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "shop_item_id" TEXT,
  "colors" JSONB NOT NULL,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "share_themes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "share_themes_active_sort_idx" ON "share_themes" ("is_active", "sort_order", "id");

INSERT INTO "share_themes" ("id", "name", "shop_item_id", "colors", "is_active", "sort_order")
VALUES
  (
    'chalk',
    'Chalk',
    NULL,
    '{"background":"#F1EDE4","surface":"#E6E0D3","border":"#CFC7B6","text":"#17191B","muted_text":"#5A5E63","accent":"#FF5B1F","route_stroke":"#000000"}'::jsonb,
    true,
    10
  ),
  (
    'dusk',
    'Dusk',
    'theme_dusk',
    '{"background":"#1F1435","surface":"#2D1B4E","border":"#4C3575","text":"#FFF7ED","muted_text":"#D6C7F0","accent":"#F97316","route_stroke":"#FB923C"}'::jsonb,
    true,
    20
  )
ON CONFLICT ("id") DO NOTHING;

CREATE TABLE "share_configs" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "route_trim_m" DOUBLE PRECISION NOT NULL DEFAULT 150,
  "route_jitter_ratio" DOUBLE PRECISION NOT NULL DEFAULT 0.03,
  "route_max_points" INTEGER NOT NULL DEFAULT 48,
  "expires_after_days" INTEGER,
  "toggles" JSONB NOT NULL,
  "card_width" INTEGER NOT NULL DEFAULT 1080,
  "card_height" INTEGER NOT NULL DEFAULT 1350,
  "public_base_url" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "share_configs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "share_configs_singleton_check" CHECK ("id" = 1)
);

INSERT INTO "share_configs" (
  "id",
  "route_trim_m",
  "route_jitter_ratio",
  "route_max_points",
  "expires_after_days",
  "toggles",
  "card_width",
  "card_height"
)
VALUES (
  1,
  150,
  0.03,
  48,
  NULL,
  '{"route":{"default":true},"pace":{"default":true},"coins":{"default":true},"podium":{"default":false}}'::jsonb,
  1080,
  1350
)
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "shares"
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN "theme_id" TEXT NOT NULL DEFAULT 'chalk',
  ADD COLUMN "theme_colors" JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN "options" JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN "title" TEXT NOT NULL DEFAULT 'ChaloBhaage Run',
  ADD COLUMN "date_label" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "distance_label" TEXT NOT NULL DEFAULT '0.00 KM',
  ADD COLUMN "route_preview" JSONB NOT NULL DEFAULT '{"points":[]}'::jsonb,
  ADD COLUMN "idempotency_key" TEXT,
  ADD COLUMN "request_hash" TEXT,
  ADD COLUMN "dedupe_key" TEXT,
  ADD COLUMN "expires_at" TIMESTAMPTZ(6),
  ADD COLUMN "disabled_at" TIMESTAMPTZ(6),
  ADD COLUMN "disabled_reason" TEXT,
  ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "shares"
SET "status" = 'revoked'
WHERE "revoked_at" IS NOT NULL;

ALTER TABLE "shares"
  ADD CONSTRAINT "shares_status_check"
  CHECK ("status" IN ('active', 'revoked', 'expired', 'disabled'));

CREATE INDEX "shares_kind_ref_idx" ON "shares" ("kind", "ref_id");
CREATE INDEX "shares_expiry_idx" ON "shares" ("status", "expires_at") WHERE "status" = 'active' AND "expires_at" IS NOT NULL;
CREATE UNIQUE INDEX "shares_owner_idempotency_uq" ON "shares" ("owner_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE UNIQUE INDEX "shares_active_dedupe_uq" ON "shares" ("owner_id", "kind", "ref_id", "dedupe_key") WHERE "status" = 'active' AND "dedupe_key" IS NOT NULL;
