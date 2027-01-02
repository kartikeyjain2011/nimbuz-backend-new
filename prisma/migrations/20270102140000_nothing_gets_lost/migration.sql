-- What other services tell us (Razorpay, Clerk) is written down first and worked off after that, so nothing gets lost when
-- a process dies in between or the other side doesn't answer. And how the last look at each service went.

-- ─── Messages from outside ───────────────────────────────────────────────────
ALTER TABLE "WebhookEvent"
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'razorpay',
  ADD COLUMN "handledAt" TIMESTAMPTZ(3),
  ADD COLUMN "result" TEXT,
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nextAttemptAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "lastError" TEXT;
-- what is here already was done when it came in
UPDATE "WebhookEvent" SET "handledAt" = "receivedAt", "nextAttemptAt" = NULL;
ALTER TABLE "WebhookEvent"
  ADD CONSTRAINT "WebhookEvent_source" CHECK ("source" IN ('razorpay', 'clerk')),
  ADD CONSTRAINT "WebhookEvent_attempts" CHECK ("attempts" >= 0);
CREATE INDEX "WebhookEvent_open" ON "WebhookEvent"("nextAttemptAt") WHERE ("handledAt" IS NULL);
CREATE INDEX "WebhookEvent_source_receivedAt_idx" ON "WebhookEvent"("source", "receivedAt");

-- ─── How it looks at the other side ──────────────────────────────────────────
CREATE TABLE "ServiceCheck" (
    "service" TEXT NOT NULL,
    "since" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "okAt" TIMESTAMPTZ(3),
    "checked" INTEGER NOT NULL DEFAULT 0,
    "repaired" INTEGER NOT NULL DEFAULT 0,
    "open" INTEGER NOT NULL DEFAULT 0,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "lastError" TEXT,

    CONSTRAINT "ServiceCheck_pkey" PRIMARY KEY ("service"),
    CONSTRAINT "ServiceCheck_numbers" CHECK ("checked" >= 0 AND "repaired" >= 0 AND "open" >= 0)
);
