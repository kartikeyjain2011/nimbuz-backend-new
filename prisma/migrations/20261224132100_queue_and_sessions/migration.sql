-- Queue places, sessions, machines and trial passes that can't contradict each other, whatever the API processes do.
--   1. new tables and columns   2. repair of existing rows   3. rules: one place / one session / one machine
-- See deploy/ROLLOUT.md for a read-only check of what step 2 would change.

-- ─── 1. Tables and columns ───────────────────────────────────────────────────

CREATE TYPE "RigStatus" AS ENUM ('free', 'held', 'in_use', 'releasing', 'offline');

CREATE TABLE "Rig" (
    "name" TEXT NOT NULL,
    "regionId" TEXT NOT NULL,
    "tier" "PlanId" NOT NULL,
    "provider" TEXT NOT NULL,
    "status" "RigStatus" NOT NULL DEFAULT 'offline',
    "statusAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "queueEntryId" TEXT,
    "sessionId" TEXT,
    "publicIp" TEXT,
    "streamUrl" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "retryAt" TIMESTAMPTZ(3),
    "note" TEXT,
    "workUntil" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Rig_pkey" PRIMARY KEY ("name")
);

CREATE TABLE "PlayEvent" (
    "seq" BIGSERIAL NOT NULL,
    "id" TEXT NOT NULL DEFAULT gen_random_uuid(),
    "type" TEXT NOT NULL,
    "userId" TEXT,
    "regionId" TEXT,
    "queueEntryId" TEXT,
    "sessionId" TEXT,
    "trialPassId" TEXT,
    "rigName" TEXT,
    "reason" TEXT,
    "data" JSONB NOT NULL DEFAULT '{}',
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ(3),
    "handledAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,

    CONSTRAINT "PlayEvent_pkey" PRIMARY KEY ("seq")
);

CREATE TABLE "HandledEvent" (
    "handler" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HandledEvent_pkey" PRIMARY KEY ("handler","eventId")
);

CREATE TABLE "WorkerLease" (
    "name" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "until" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WorkerLease_pkey" PRIMARY KEY ("name")
);

ALTER TABLE "Region" ADD COLUMN "pingUrl" TEXT;

ALTER TABLE "QueueEntry"
  ADD COLUMN "queuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "readyExpiresAt" TIMESTAMPTZ(3),
  ADD COLUMN "endedAt" TIMESTAMPTZ(3),
  ADD COLUMN "endReason" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "PlaySession"
  ADD COLUMN "queueEntryId" TEXT,
  ADD COLUMN "bootAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "bootAttempts" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "rigReadyAt" TIMESTAMPTZ(3),
  ADD COLUMN "lastSeenAt" TIMESTAMPTZ(3),
  ADD COLUMN "endsAt" TIMESTAMPTZ(3),
  ADD COLUMN "playedUntil" TIMESTAMPTZ(3),
  ADD COLUMN "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- invoices and payments are kept when an account is deleted
ALTER TABLE "Invoice" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "Payment" ALTER COLUMN "userId" DROP NOT NULL;
ALTER TABLE "Payment" DROP CONSTRAINT "Payment_userId_fkey";

DROP INDEX "QueueEntry_regionId_kind_status_idx";
DROP INDEX "QueueEntry_regionId_status_priority_createdAt_idx";

-- ─── 2. Existing rows ────────────────────────────────────────────────────────

-- The place in line is when they joined. Nobody holds a machine in the new model yet, so a player whose turn it was
-- goes back to the front and is called again within seconds.
UPDATE "QueueEntry" SET "queuedAt" = "createdAt";
UPDATE "QueueEntry" SET "status" = 'waiting', "readyAt" = NULL WHERE "status" = 'ready';
UPDATE "QueueEntry" SET "readyAt" = "createdAt" WHERE "readyAt" < "createdAt";

-- One place per player: the oldest one stays.
UPDATE "QueueEntry" SET "status" = 'cancelled', "endedAt" = CURRENT_TIMESTAMP, "endReason" = 'switched'
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY "userId" ORDER BY "createdAt", "id") AS n
    FROM "QueueEntry" WHERE "status" = 'waiting') q
  WHERE n > 1);

-- Impossible values.
UPDATE "PlaySession" SET "fps" = NULL WHERE "fps" < 1 OR "fps" > 480;
UPDATE "PlaySession" SET "runningAt" = "startedAt" WHERE "runningAt" < "startedAt";
UPDATE "PlaySession" SET "endedAt" = COALESCE("runningAt", "startedAt") WHERE "endedAt" < COALESCE("runningAt", "startedAt");
UPDATE "PlaySession" SET "endedAt" = NULL WHERE "status" IN ('starting', 'running') AND "endedAt" IS NOT NULL;
UPDATE "PlaySession" SET "endedAt" = COALESCE("runningAt", "startedAt") WHERE "status" IN ('ended', 'failed') AND "endedAt" IS NULL;
UPDATE "PlaySession" SET "runningAt" = NULL WHERE "status" = 'starting';

-- One live session per player and per machine: the newest one stays, an older one ended when the next one began.
WITH live AS (
  SELECT "id",
         lead("startedAt") OVER (PARTITION BY "userId" ORDER BY "startedAt", "id") AS next_of_player,
         lead("startedAt") OVER (PARTITION BY COALESCE("vmName", "id") ORDER BY "startedAt", "id") AS next_on_machine
  FROM "PlaySession" WHERE "status" IN ('starting', 'running'))
UPDATE "PlaySession" s
SET "status" = 'ended', "endReason" = 'sweeper',
    "endedAt" = GREATEST(s."startedAt", s."runningAt", LEAST(live.next_of_player, live.next_on_machine))
FROM live WHERE live."id" = s."id" AND (live.next_of_player IS NOT NULL OR live.next_on_machine IS NOT NULL);

UPDATE "PlaySession" SET "bootAt" = "startedAt", "playedUntil" = CASE WHEN "runningAt" IS NOT NULL THEN "endedAt" END;
UPDATE "PlaySession" SET "rigReadyAt" = COALESCE("runningAt", "startedAt"), "lastSeenAt" = CURRENT_TIMESTAMP WHERE "status" = 'running';

-- Trial passes: links that point nowhere, and passes stuck as "in use" by a session that is over.
UPDATE "QueueEntry" q SET "trialPassId" = NULL WHERE "trialPassId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "TrialPass" p WHERE p."id" = q."trialPassId");
UPDATE "PlaySession" s SET "trialPassId" = NULL WHERE "trialPassId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "TrialPass" p WHERE p."id" = s."trialPassId");
UPDATE "PlaySession" SET "trialPassId" = NULL
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (PARTITION BY "trialPassId" ORDER BY "startedAt", "id") AS n
    FROM "PlaySession" WHERE "trialPassId" IS NOT NULL AND ("status" IN ('starting', 'running') OR "runningAt" IS NOT NULL)) s
  WHERE n > 1);
-- the session a pass was used for (this column used to hold the queue entry's id at times)
UPDATE "TrialPass" p SET "sessionId" = (
  SELECT s."id" FROM "PlaySession" s
  WHERE s."trialPassId" = p."id" AND (s."status" IN ('starting', 'running') OR s."runningAt" IS NOT NULL));
UPDATE "TrialPass" p SET "status" = 'used', "startedAt" = COALESCE(p."startedAt", s."startedAt"), "endedAt" = GREATEST(p."startedAt", s."endedAt"),
  "usedSeconds" = LEAST(p."minutes" * 60, EXTRACT(EPOCH FROM s."endedAt" - s."runningAt")::int)
FROM "PlaySession" s WHERE s."id" = p."sessionId" AND p."status" <> 'used' AND s."status" IN ('ended', 'failed');
UPDATE "TrialPass" p SET "status" = 'active', "startedAt" = COALESCE(p."startedAt", s."startedAt"), "endedAt" = NULL
FROM "PlaySession" s WHERE s."id" = p."sessionId" AND s."status" IN ('starting', 'running');
-- paid for, never played: the player gets it back, with a day to use it
UPDATE "TrialPass" SET "status" = 'unused', "expiresAt" = GREATEST("expiresAt", CURRENT_TIMESTAMP + INTERVAL '1 day') WHERE "status" = 'active' AND "sessionId" IS NULL;
UPDATE "TrialPass" SET "startedAt" = NULL, "endedAt" = NULL WHERE "status" IN ('unused', 'expired');

UPDATE "Invoice" i SET "userId" = NULL WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = i."userId");

-- ─── 3. Rules ────────────────────────────────────────────────────────────────

CREATE UNIQUE INDEX "QueueEntry_one_place_per_player" ON "QueueEntry"("userId") WHERE (status IN ('waiting', 'ready'));
CREATE UNIQUE INDEX "PlaySession_one_live_per_player" ON "PlaySession"("userId") WHERE (status IN ('starting', 'running'));
CREATE UNIQUE INDEX "PlaySession_one_live_per_machine" ON "PlaySession"("vmName") WHERE (status IN ('starting', 'running'));
CREATE UNIQUE INDEX "PlaySession_one_per_trial_pass" ON "PlaySession"("trialPassId") WHERE (status IN ('starting', 'running') OR "runningAt" IS NOT NULL);
CREATE UNIQUE INDEX "PlaySession_queueEntryId_key" ON "PlaySession"("queueEntryId");
CREATE UNIQUE INDEX "TrialPass_sessionId_key" ON "TrialPass"("sessionId");
CREATE UNIQUE INDEX "Rig_queueEntryId_key" ON "Rig"("queueEntryId");
CREATE UNIQUE INDEX "Rig_sessionId_key" ON "Rig"("sessionId");
CREATE UNIQUE INDEX "PlayEvent_id_key" ON "PlayEvent"("id");

CREATE INDEX "QueueEntry_line" ON "QueueEntry"("regionId", "kind", "priority" DESC, "queuedAt", "id") WHERE (status = 'waiting');
CREATE INDEX "QueueEntry_holds" ON "QueueEntry"("readyExpiresAt") WHERE (status = 'ready');
CREATE INDEX "QueueEntry_userId_createdAt_idx" ON "QueueEntry"("userId", "createdAt");
CREATE INDEX "QueueEntry_trialPassId_idx" ON "QueueEntry"("trialPassId");
CREATE INDEX "PlaySession_regionId_endedAt_idx" ON "PlaySession"("regionId", "endedAt");
CREATE INDEX "PlaySession_deviceId_idx" ON "PlaySession"("deviceId");
CREATE INDEX "Rig_regionId_status_idx" ON "Rig"("regionId", "status");
CREATE INDEX "PlayEvent_outbox" ON "PlayEvent"("seq") WHERE ("publishedAt" IS NULL OR "handledAt" IS NULL);
CREATE INDEX "PlayEvent_userId_seq_idx" ON "PlayEvent"("userId", "seq");
CREATE INDEX "PlayEvent_sessionId_idx" ON "PlayEvent"("sessionId");
CREATE INDEX "PlayEvent_queueEntryId_idx" ON "PlayEvent"("queueEntryId");
CREATE INDEX "HandledEvent_at_idx" ON "HandledEvent"("at");
CREATE INDEX "LibraryItem_gameSlug_idx" ON "LibraryItem"("gameSlug");
CREATE INDEX "UserAchievement_achievementId_idx" ON "UserAchievement"("achievementId");

ALTER TABLE "Rig" ADD CONSTRAINT "Rig_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "Region"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Rig" ADD CONSTRAINT "Rig_queueEntryId_fkey" FOREIGN KEY ("queueEntryId") REFERENCES "QueueEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Rig" ADD CONSTRAINT "Rig_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "QueueEntry" ADD CONSTRAINT "QueueEntry_trialPassId_fkey" FOREIGN KEY ("trialPassId") REFERENCES "TrialPass"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_queueEntryId_fkey" FOREIGN KEY ("queueEntryId") REFERENCES "QueueEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_trialPassId_fkey" FOREIGN KEY ("trialPassId") REFERENCES "TrialPass"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TrialPass" ADD CONSTRAINT "TrialPass_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlayEvent" ADD CONSTRAINT "PlayEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Values that can't be true. (Prisma has no syntax for these; it leaves them alone.)
ALTER TABLE "QueueEntry"
  ADD CONSTRAINT "QueueEntry_kind" CHECK ("kind" IN ('main', 'trial') AND ("kind" = 'trial') = ("plan" = 'trial')),
  ADD CONSTRAINT "QueueEntry_priority" CHECK ("priority" >= 0),
  ADD CONSTRAINT "QueueEntry_times" CHECK ("queuedAt" <= "createdAt" AND "readyAt" >= "createdAt" AND "readyExpiresAt" > "readyAt" AND "endedAt" >= "createdAt"),
  ADD CONSTRAINT "QueueEntry_ready" CHECK ("status" <> 'ready' OR ("readyAt" IS NOT NULL AND "readyExpiresAt" IS NOT NULL)),
  ADD CONSTRAINT "QueueEntry_open" CHECK ("status" NOT IN ('waiting', 'ready') OR ("endedAt" IS NULL AND "endReason" IS NULL)),
  ADD CONSTRAINT "QueueEntry_endReason" CHECK ("endReason" IN ('started', 'left', 'switched', 'not_started', 'away', 'no_access', 'account_deleted'));

ALTER TABLE "PlaySession"
  ADD CONSTRAINT "PlaySession_times" CHECK ("bootAt" >= "startedAt" AND "rigReadyAt" >= "startedAt" AND "runningAt" >= "startedAt" AND "endedAt" >= "startedAt" AND "endedAt" >= "runningAt"),
  ADD CONSTRAINT "PlaySession_playedUntil" CHECK ("playedUntil" IS NULL OR ("runningAt" IS NOT NULL AND "endedAt" IS NOT NULL AND "playedUntil" BETWEEN "runningAt" AND "endedAt")),
  ADD CONSTRAINT "PlaySession_ended" CHECK (("status" IN ('ended', 'failed')) = ("endedAt" IS NOT NULL)),
  ADD CONSTRAINT "PlaySession_starting" CHECK ("status" <> 'starting' OR "runningAt" IS NULL),
  ADD CONSTRAINT "PlaySession_fps" CHECK ("fps" BETWEEN 1 AND 480),
  ADD CONSTRAINT "PlaySession_bootAttempts" CHECK ("bootAttempts" >= 1),
  ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'account_deleted', 'sweeper'));

ALTER TABLE "Rig"
  ADD CONSTRAINT "Rig_holder" CHECK (("queueEntryId" IS NULL OR "status" = 'held') AND ("sessionId" IS NULL OR "status" = 'in_use')),
  ADD CONSTRAINT "Rig_provider" CHECK ("provider" IN ('kubevirt', 'fixed', 'simulated')),
  ADD CONSTRAINT "Rig_failures" CHECK ("failures" >= 0);

ALTER TABLE "TrialPass"
  ADD CONSTRAINT "TrialPass_amounts" CHECK ("amount" >= 0 AND "minutes" > 0 AND "usedSeconds" BETWEEN 0 AND "minutes" * 60),
  ADD CONSTRAINT "TrialPass_times" CHECK ("expiresAt" > "purchasedAt" AND "endedAt" >= "startedAt"),
  ADD CONSTRAINT "TrialPass_unused" CHECK ("status" NOT IN ('unused', 'expired') OR ("startedAt" IS NULL AND "sessionId" IS NULL));

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount" CHECK ("amount" >= 0);
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_amounts" CHECK ("taxable" >= 0 AND "gst" >= 0 AND "total" = "taxable" + "gst");
ALTER TABLE "WaitlistEntry" ADD CONSTRAINT "WaitlistEntry_amounts" CHECK ("amount" >= 0 AND "months" > 0);
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_period" CHECK ("months" > 0 AND "currentEnd" > "currentStart");
ALTER TABLE "MonthlyUsage" ADD CONSTRAINT "MonthlyUsage_values" CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$' AND "periodEnd" > "periodStart" AND "limitSeconds" >= 0 AND "usedSeconds" >= 0 AND "sessionCount" >= 0);
ALTER TABLE "Region" ADD CONSTRAINT "Region_capacity" CHECK ("capacity" >= 0);
ALTER TABLE "LibraryItem" ADD CONSTRAINT "LibraryItem_values" CHECK ("playtimeMinutes" >= 0 AND "progress" BETWEEN 0 AND 100);
ALTER TABLE "UserStats" ADD CONSTRAINT "UserStats_values" CHECK ("xp" >= 0 AND "level" >= 1 AND "totalMinutes" >= 0 AND "gamesPlayed" >= 0 AND "currentStreak" >= 0 AND "longestStreak" >= "currentStreak");
ALTER TABLE "Achievement" ADD CONSTRAINT "Achievement_values" CHECK ("goal" > 0 AND "xp" >= 0);
ALTER TABLE "UserAchievement" ADD CONSTRAINT "UserAchievement_progress" CHECK ("progress" >= 0);
ALTER TABLE "MailLog" ADD CONSTRAINT "MailLog_attempts" CHECK ("attempts" >= 0);
