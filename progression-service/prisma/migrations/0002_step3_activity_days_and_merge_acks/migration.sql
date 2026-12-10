-- Add user_activity_days for accurate streak & freeze validation and merge_acks for replay-safe account merge acks

CREATE TABLE "user_activity_days" (
  "user_id" TEXT NOT NULL,
  "day" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "user_activity_days_pkey" PRIMARY KEY ("user_id", "day")
);

CREATE TABLE "merge_acks" (
  "merge_id" TEXT NOT NULL,
  "acked_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

  CONSTRAINT "merge_acks_pkey" PRIMARY KEY ("merge_id")
);
