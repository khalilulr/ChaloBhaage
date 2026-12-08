-- ChaloBhaage wallet-service initial schema (wallet_db)
-- Append-only ledger + CHECK constraints + partial indexes + outbox/processed_events

CREATE TABLE "ledger" (
  "id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "owner_type" TEXT NOT NULL CHECK ("owner_type" IN ('guest', 'user')),
  "delta" INTEGER NOT NULL CHECK ("delta" <> 0),
  "reason" TEXT NOT NULL CHECK ("reason" IN (
    'run_verified', 'walk_verified', 'treadmill_verified',
    'level_clear', 'level_skip', 'streak_freeze', 'shop_purchase',
    'refund', 'adjustment', 'merge_transfer'
  )),
  "ref_id" TEXT,
  "idempotency_key" TEXT NOT NULL,
  "meta" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "ledger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ledger_idempotency_key_key" ON "ledger" ("idempotency_key");
CREATE INDEX "ledger_owner_created" ON "ledger" ("owner_id", "created_at" DESC, "id" DESC);
CREATE INDEX "ledger_ref" ON "ledger" ("ref_id") WHERE "ref_id" IS NOT NULL;

CREATE TABLE "balances" (
  "owner_id" TEXT NOT NULL,
  "balance" INTEGER NOT NULL DEFAULT 0 CHECK ("balance" >= 0),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "balances_pkey" PRIMARY KEY ("owner_id")
);

CREATE TABLE "holds" (
  "id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "activity_id" TEXT NOT NULL,
  "amount" INTEGER NOT NULL CHECK ("amount" >= 0),
  "state" TEXT NOT NULL DEFAULT 'held' CHECK ("state" IN ('held', 'released', 'forfeited')),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "resolved_at" TIMESTAMPTZ(6),
  "resolution" TEXT,

  CONSTRAINT "holds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "holds_activity_id_key" ON "holds" ("activity_id");
CREATE INDEX "holds_owner_held" ON "holds" ("owner_id") WHERE "state" = 'held';
CREATE INDEX "holds_held_created" ON "holds" ("created_at") WHERE "state" = 'held';

CREATE TABLE "purchases" (
  "id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "item_id" TEXT NOT NULL,
  "item_type" TEXT NOT NULL,
  "price" INTEGER NOT NULL,
  "ledger_id" TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "purchases_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchases_ledger_id_fkey" FOREIGN KEY ("ledger_id") REFERENCES "ledger"("id") ON DELETE NO ACTION ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX "purchases_idempotency_key_key" ON "purchases" ("idempotency_key");
CREATE UNIQUE INDEX "purchases_owned_once" ON "purchases" ("owner_id", "item_id") WHERE "item_type" <> 'streak_freeze';

CREATE TABLE "pace_baselines" (
  "owner_id" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('run', 'walk')),
  "runs_count" INTEGER NOT NULL DEFAULT 0,
  "avg_pace_s_per_km" NUMERIC(8, 2),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "pace_baselines_pkey" PRIMARY KEY ("owner_id", "type")
);

CREATE TABLE "owner_tiers" (
  "owner_id" TEXT NOT NULL,
  "type" TEXT NOT NULL CHECK ("type" IN ('run', 'walk')),
  "tier" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "owner_tiers_pkey" PRIMARY KEY ("owner_id", "type")
);

CREATE TABLE "wallet_aliases" (
  "guest_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "merge_id" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "wallet_aliases_pkey" PRIMARY KEY ("guest_id")
);

CREATE TABLE "reconciliation_runs" (
  "id" TEXT NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL,
  "finished_at" TIMESTAMPTZ(6),
  "owners_checked" INTEGER NOT NULL DEFAULT 0,
  "mismatches" INTEGER NOT NULL DEFAULT 0,
  "detail" JSONB NOT NULL DEFAULT '[]',

  CONSTRAINT "reconciliation_runs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ(6),

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_unpublished" ON "outbox" ("created_at") WHERE "published_at" IS NULL;

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);

-- Append-only enforcement on ledger unless wallet.allow_purge = 'on' is set in transaction
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('wallet.allow_purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ledger table is append-only; UPDATE and DELETE are forbidden outside purge';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_append_only
BEFORE UPDATE OR DELETE ON "ledger"
FOR EACH ROW
EXECUTE FUNCTION prevent_ledger_mutation();
