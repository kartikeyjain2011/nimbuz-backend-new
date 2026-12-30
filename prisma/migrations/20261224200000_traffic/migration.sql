-- How many people use Nimbus, when, and with how many machines. The numbers are worked out from QueueEntry, PlaySession,
-- PlayEvent and RigShift (src/traffic), so they can be thrown away and made again.

-- ─── Test players don't count ────────────────────────────────────────────────
ALTER TABLE "User" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

-- Clerk's test addresses and the stress test's. Anyone else can be marked by hand; the mark stays.
CREATE FUNCTION user_is_test() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."email" ~* '(\+clerk_test@|@stress\.test$)' THEN NEW."isTest" := true; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER user_is_test BEFORE INSERT OR UPDATE OF "email" ON "User" FOR EACH ROW EXECUTE FUNCTION user_is_test();
UPDATE "User" SET "isTest" = true WHERE "email" ~* '(\+clerk_test@|@stress\.test$)';

-- ─── When each machine was there ─────────────────────────────────────────────
-- "Rig" only says what is true now. A row here is one stretch of time in which a machine could be used.
CREATE TABLE "RigShift" (
    "id" BIGSERIAL NOT NULL,
    "rigName" TEXT NOT NULL,
    "regionId" TEXT NOT NULL,
    "tier" "PlanId" NOT NULL,
    "provider" TEXT NOT NULL,
    "from" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "until" TIMESTAMPTZ(3),

    CONSTRAINT "RigShift_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RigShift_times" CHECK ("until" >= "from")
);
CREATE UNIQUE INDEX "RigShift_open" ON "RigShift"("rigName") WHERE ("until" IS NULL);
CREATE INDEX "RigShift_until_idx" ON "RigShift"("until");

-- In the database, so no way of changing a machine can forget it.
CREATE FUNCTION rig_shift() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was BOOLEAN := false;
  is_on BOOLEAN := false;
  same BOOLEAN := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN was := OLD."status" <> 'offline'; END IF;
  IF TG_OP <> 'DELETE' THEN is_on := NEW."status" <> 'offline'; END IF;
  IF was AND is_on THEN same := OLD."name" = NEW."name" AND OLD."regionId" = NEW."regionId" AND OLD."tier" = NEW."tier" AND OLD."provider" = NEW."provider"; END IF;
  IF was AND NOT same THEN
    UPDATE "RigShift" SET "until" = GREATEST(clock_timestamp(), "from") WHERE "rigName" = OLD."name" AND "until" IS NULL;
  END IF;
  IF is_on AND NOT same THEN
    INSERT INTO "RigShift" ("rigName", "regionId", "tier", "provider") VALUES (NEW."name", NEW."regionId", NEW."tier", NEW."provider")
    ON CONFLICT ("rigName") WHERE ("until" IS NULL) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER rig_shift AFTER INSERT OR DELETE OR UPDATE OF "name", "status", "regionId", "tier", "provider" ON "Rig" FOR EACH ROW EXECUTE FUNCTION rig_shift();
-- Machines that are there now. What happened before today isn't known, and isn't made up.
INSERT INTO "RigShift" ("rigName", "regionId", "tier", "provider") SELECT "name", "regionId", "tier", "provider" FROM "Rig" WHERE "status" <> 'offline';

-- ─── The history: one row per hour, day, week and month ──────────────────────
-- No user, session or machine is named in it. Periods are India's; the times are stored in UTC.
CREATE TABLE "TrafficPeriod" (
    "environment" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "start" TIMESTAMPTZ(3) NOT NULL,
    "end" TIMESTAMPTZ(3) NOT NULL,
    "dimension" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "complete" BOOLEAN NOT NULL,
    "peakOnline" INTEGER NOT NULL DEFAULT 0,
    "peakOnlineAt" TIMESTAMPTZ(3),
    "peakPlaying" INTEGER NOT NULL DEFAULT 0,
    "peakPlayingAt" TIMESTAMPTZ(3),
    "peakWaiting" INTEGER NOT NULL DEFAULT 0,
    "peakWaitingAt" TIMESTAMPTZ(3),
    "peakMachines" INTEGER NOT NULL DEFAULT 0,
    "peakMachinesAt" TIMESTAMPTZ(3),
    "machinesMost" INTEGER,
    "machineSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "machineSecondsAvailable" DOUBLE PRECISION,
    "users" INTEGER NOT NULL DEFAULT 0,
    "players" INTEGER NOT NULL DEFAULT 0,
    "newPlayers" INTEGER NOT NULL DEFAULT 0,
    "signUps" INTEGER,
    "playedSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "joins" INTEGER NOT NULL DEFAULT 0,
    "starts" INTEGER NOT NULL DEFAULT 0,
    "plays" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "refused" INTEGER NOT NULL DEFAULT 0,
    "leftWaiting" INTEGER NOT NULL DEFAULT 0,
    "missedTurn" INTEGER NOT NULL DEFAULT 0,
    "called" INTEGER NOT NULL DEFAULT 0,
    "waitMedian" DOUBLE PRECISION,
    "waitP90" DOUBLE PRECISION,
    "waitLongest" DOUBLE PRECISION,
    "computedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrafficPeriod_pkey" PRIMARY KEY ("environment","unit","dimension","value","start"),
    CONSTRAINT "TrafficPeriod_what" CHECK ("environment" IN ('local', 'production') AND "unit" IN ('hour', 'day', 'week', 'month') AND "dimension" IN ('all', 'region', 'plan', 'game') AND ("dimension" = 'all') = ("value" = '')),
    CONSTRAINT "TrafficPeriod_times" CHECK ("end" > "start" AND "peakOnlineAt" BETWEEN "start" AND "end" AND "peakPlayingAt" BETWEEN "start" AND "end" AND "peakWaitingAt" BETWEEN "start" AND "end" AND "peakMachinesAt" BETWEEN "start" AND "end"),
    CONSTRAINT "TrafficPeriod_people" CHECK ("peakPlaying" <= "peakOnline" AND "peakWaiting" <= "peakOnline" AND "peakPlaying" <= "players" AND "peakOnline" <= "users" AND "players" <= "users" AND "newPlayers" <= "players")
);

CREATE TABLE "TrafficState" (
    "environment" TEXT NOT NULL,
    "doneUntil" TIMESTAMPTZ(3) NOT NULL,
    "firstHour" TIMESTAMPTZ(3) NOT NULL,
    "longPeriodsAt" TIMESTAMPTZ(3) NOT NULL,
    "ranAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TrafficState_pkey" PRIMARY KEY ("environment")
);

-- For finding what changed since the last run, and what overlaps a period.
CREATE INDEX "QueueEntry_createdAt_idx" ON "QueueEntry"("createdAt");
CREATE INDEX "QueueEntry_endedAt_idx" ON "QueueEntry"("endedAt");
CREATE INDEX "PlaySession_startedAt_idx" ON "PlaySession"("startedAt");
CREATE INDEX "PlaySession_endedAt_idx" ON "PlaySession"("endedAt");
