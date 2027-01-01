ALTER TABLE "rooms"
  ADD COLUMN IF NOT EXISTS "finish_grace_until" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "rooms_status_finish_grace"
  ON "rooms"("status", "finish_grace_until");
