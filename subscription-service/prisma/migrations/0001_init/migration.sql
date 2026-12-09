-- ChaloBhaage subscription-service initial schema (subscription_db)

CREATE TABLE "subscriptions" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "store" TEXT NOT NULL CHECK ("store" IN ('apple', 'google', 'admin')),
  "product_id" TEXT NOT NULL,
  "original_txn_id" TEXT NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('active', 'grace', 'expired', 'cancelled', 'refunded')),
  "current_period_end" TIMESTAMPTZ(6) NOT NULL,
  "auto_renew" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "subscriptions_original_txn_id_key" ON "subscriptions" ("original_txn_id");
CREATE INDEX "subscriptions_user_id_idx" ON "subscriptions" ("user_id");
CREATE INDEX "subscriptions_status_period_end_idx" ON "subscriptions" ("status", "current_period_end");

CREATE TABLE "receipts" (
  "id" TEXT NOT NULL,
  "subscription_id" TEXT,
  "user_id" TEXT NOT NULL,
  "store" TEXT NOT NULL CHECK ("store" IN ('apple', 'google', 'admin')),
  "product_id" TEXT,
  "original_txn_id" TEXT,
  "raw" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "receipts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "receipts_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE SET NULL ON UPDATE NO ACTION
);

CREATE INDEX "receipts_user_created_idx" ON "receipts" ("user_id", "created_at" DESC);

CREATE TABLE "user_premium" (
  "user_id" TEXT NOT NULL,
  "premium" BOOLEAN NOT NULL DEFAULT false,
  "premium_until" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_premium_pkey" PRIMARY KEY ("user_id")
);

CREATE TABLE "idempotency_keys" (
  "idempotency_key" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "response" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("idempotency_key")
);

CREATE INDEX "idempotency_keys_user_id_idx" ON "idempotency_keys" ("user_id");

CREATE TABLE "outbox" (
  "id" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ(6),

  CONSTRAINT "outbox_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outbox_unpublished_idx" ON "outbox" ("published_at", "created_at", "id");

CREATE TABLE "processed_events" (
  "event_id" TEXT NOT NULL,
  "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("event_id")
);
