DROP INDEX IF EXISTS "rooms_status_finish_grace";

ALTER TABLE "rooms"
  DROP COLUMN IF EXISTS "finish_grace_until";
