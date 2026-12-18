-- Down migration for 0003_shop_catalogue_ledger_status_and_equip

DROP TABLE IF EXISTS "shop_item_audit_logs";
DROP TABLE IF EXISTS "user_equipped";
DROP TABLE IF EXISTS "consumable_usages";
DROP INDEX IF EXISTS "purchases_owner_item_idx";

CREATE UNIQUE INDEX IF NOT EXISTS "purchases_owned_once"
  ON "purchases" ("owner_id", "item_id") WHERE "item_type" <> 'streak_freeze';

DROP TABLE IF EXISTS "shop_items";

DROP INDEX IF EXISTS "holds_ledger_id_idx";
ALTER TABLE "holds" DROP CONSTRAINT IF EXISTS "holds_ledger_id_fkey";
ALTER TABLE "holds" DROP COLUMN IF EXISTS "ledger_id";

DROP TRIGGER IF EXISTS trg_ledger_status_history_append_only ON "ledger_status_history";
DROP TABLE IF EXISTS "ledger_status_history";
