-- What is measured while people play, and a log nobody can rewrite.

-- ─── The stream, as the player's browser received it ─────────────────────────
CREATE TABLE "StreamSample" (
    "sessionId" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "seconds" DOUBLE PRECISION NOT NULL,
    "fps" DOUBLE PRECISION NOT NULL,
    "targetFps" INTEGER,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "bitrateKbps" INTEGER NOT NULL,
    "lossPercent" DOUBLE PRECISION NOT NULL,
    "pingMs" INTEGER,
    "jitterMs" INTEGER,
    "freezes" INTEGER NOT NULL DEFAULT 0,
    "codec" TEXT,

    CONSTRAINT "StreamSample_pkey" PRIMARY KEY ("sessionId","at"),
    CONSTRAINT "StreamSample_values" CHECK ("seconds" > 0 AND "fps" BETWEEN 0 AND 1000 AND "width" > 0 AND "height" > 0 AND "bitrateKbps" >= 0 AND "lossPercent" BETWEEN 0 AND 100 AND "pingMs" >= 0 AND "jitterMs" >= 0 AND "freezes" >= 0)
);
CREATE INDEX "StreamSample_at_idx" ON "StreamSample"("at");
ALTER TABLE "StreamSample" ADD CONSTRAINT "StreamSample_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── What the machine says about itself, while a session is on it ────────────
-- Nothing has been stored here yet outside of tests; the user and the game are the session's and can't disagree with it.
DROP TABLE "HostSample";
CREATE TABLE "HostSample" (
    "sessionId" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reportedAt" TIMESTAMPTZ(3),
    "vmName" TEXT NOT NULL,
    "cpuPercent" DOUBLE PRECISION,
    "memoryPercent" DOUBLE PRECISION,
    "gpuPercent" DOUBLE PRECISION,
    "encoderPercent" DOUBLE PRECISION,
    "gpuMemMiB" INTEGER,
    "gpuTempC" DOUBLE PRECISION,
    "cpuTempC" DOUBLE PRECISION,

    CONSTRAINT "HostSample_pkey" PRIMARY KEY ("sessionId","at"),
    CONSTRAINT "HostSample_values" CHECK ("cpuPercent" BETWEEN 0 AND 100 AND "memoryPercent" BETWEEN 0 AND 100 AND "gpuPercent" BETWEEN 0 AND 100 AND "encoderPercent" BETWEEN 0 AND 100 AND "gpuMemMiB" >= 0 AND "gpuTempC" BETWEEN -50 AND 150 AND "cpuTempC" BETWEEN -50 AND 150)
);
CREATE INDEX "HostSample_at_idx" ON "HostSample"("at");
ALTER TABLE "HostSample" ADD CONSTRAINT "HostSample_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "SessionQuality" (
    "sessionId" TEXT NOT NULL,
    "measuredSeconds" DOUBLE PRECISION NOT NULL,
    "fpsAverage" DOUBLE PRECISION,
    "fpsLowest" DOUBLE PRECISION,
    "pingAverageMs" DOUBLE PRECISION,
    "pingHighestMs" INTEGER,
    "lossPercent" DOUBLE PRECISION,
    "bitrateKbps" INTEGER,
    "width" INTEGER,
    "height" INTEGER,
    "freezes" INTEGER,
    "cpuAverage" DOUBLE PRECISION,
    "cpuHighest" DOUBLE PRECISION,
    "gpuAverage" DOUBLE PRECISION,
    "gpuHighest" DOUBLE PRECISION,
    "gpuMemHighestMiB" INTEGER,
    "gpuTempHighestC" DOUBLE PRECISION,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SessionQuality_pkey" PRIMARY KEY ("sessionId")
);
ALTER TABLE "SessionQuality" ADD CONSTRAINT "SessionQuality_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PlaySession"
  ADD COLUMN "awayNotedAt" TIMESTAMPTZ(3),
  ADD COLUMN "secondsLeft" INTEGER,
  ADD CONSTRAINT "PlaySession_secondsLeft" CHECK ("secondsLeft" >= 0);

ALTER TABLE "Rig"
  ADD COLUMN "reportedAt" TIMESTAMPTZ(3),
  ADD COLUMN "bootedAt" TIMESTAMPTZ(3),
  ADD COLUMN "hostVersion" TEXT,
  ADD COLUMN "hostSha256" TEXT,
  ADD COLUMN "hostStartedAt" TIMESTAMPTZ(3),
  ADD COLUMN "secureBoot" BOOLEAN,
  ADD COLUMN "testSigning" BOOLEAN,
  ADD COLUMN "program" TEXT,
  ADD COLUMN "programFor" TEXT;
CREATE INDEX "Subscription_currentEnd_idx" ON "Subscription"("currentEnd");

-- ─── The log can only be added to ────────────────────────────────────────────
CREATE INDEX "PlayEvent_type_at_idx" ON "PlayEvent"("type", "at");
ALTER TABLE "PlayEvent" ADD CONSTRAINT "PlayEvent_type" CHECK ("type" ~ '^[a-z]+[.][a-z_]+$');

-- What happened, when and to whom can't be changed or deleted, not by the API and not by hand. Only the notes about
-- handing an event on may change, and the player's id is removed when their account is deleted.
CREATE FUNCTION play_event_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."seq", NEW."id", NEW."type", NEW."at", NEW."data", NEW."regionId", NEW."queueEntryId", NEW."sessionId", NEW."trialPassId", NEW."rigName", NEW."gameSlug", NEW."sourceId", NEW."reason")
        IS NOT DISTINCT FROM ROW(OLD."seq", OLD."id", OLD."type", OLD."at", OLD."data", OLD."regionId", OLD."queueEntryId", OLD."sessionId", OLD."trialPassId", OLD."rigName", OLD."gameSlug", OLD."sourceId", OLD."reason")
      AND (NEW."userId" IS NULL OR NEW."userId" IS NOT DISTINCT FROM OLD."userId") THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'PlayEvent is append-only: % refused', TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER play_event_append_only BEFORE UPDATE OR DELETE ON "PlayEvent" FOR EACH ROW EXECUTE FUNCTION play_event_append_only();
CREATE TRIGGER play_event_no_truncate BEFORE TRUNCATE ON "PlayEvent" FOR EACH STATEMENT EXECUTE FUNCTION play_event_append_only();

-- ─── Every session on one line ───────────────────────────────────────────────
-- For the admin report and for looking things up by hand. All of it is measured; empty means it wasn't.
CREATE VIEW "SessionReport" AS
SELECT s."id", s."userId", u."name" AS "player", u."email", s."gameSlug", g."title" AS "game", s."launcher",
  s."regionId" AS "region", s."vmName" AS "machine", s."plan", s."trialPassId" IS NOT NULL AS "trial", s."status",
  q."createdAt" AS "queuedAt",
  extract(epoch FROM q."readyAt" - q."createdAt")::float8 AS "queueSeconds",
  s."startedAt",
  extract(epoch FROM s."rigReadyAt" - s."startedAt")::float8 AS "bootSeconds",
  extract(epoch FROM s."runningAt" - s."rigReadyAt")::float8 AS "connectSeconds",
  s."runningAt" AS "playedFrom",
  COALESCE(s."playedUntil", s."lastSeenAt") AS "playedUntil",
  extract(epoch FROM COALESCE(s."playedUntil", s."lastSeenAt") - s."runningAt")::float8 AS "playedSeconds",
  s."endedAt", s."endReason", s."failReason", s."secondsLeft",
  s."resolution" AS "startResolution", s."fps" AS "startFps",
  y."measuredSeconds", y."fpsAverage", y."fpsLowest", y."pingAverageMs", y."pingHighestMs", y."lossPercent", y."bitrateKbps",
  y."width", y."height", y."freezes", y."cpuAverage", y."cpuHighest", y."gpuAverage", y."gpuHighest", y."gpuMemHighestMiB", y."gpuTempHighestC",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" = 'session.disconnected') AS "disconnects",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" LIKE 'crash.%') AS "crashes",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" LIKE 'tamper.%') AS "tamperSignals"
FROM "PlaySession" s
JOIN "User" u ON u."id" = s."userId"
JOIN "Game" g ON g."slug" = s."gameSlug"
LEFT JOIN "QueueEntry" q ON q."id" = s."queueEntryId"
LEFT JOIN "SessionQuality" y ON y."sessionId" = s."id";
