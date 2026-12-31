-- Paid time starts once the store has started the game, not with the first picture. The first picture is kept on its own.
-- Safe for the version before this one: it never looks at the new columns, and none of them has to be filled in.
ALTER TABLE "PlaySession" ADD COLUMN "connectedAt" TIMESTAMPTZ(3);
UPDATE "PlaySession" SET "connectedAt" = "runningAt" WHERE "runningAt" IS NOT NULL;
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_connected" CHECK ("connectedAt" >= "startedAt" AND "runningAt" >= "connectedAt");
-- tries that cost nothing, counted when someone joins the line
CREATE INDEX "PlaySession_unpaid" ON "PlaySession" ("userId", "connectedAt") WHERE "connectedAt" IS NOT NULL AND "runningAt" IS NULL;

ALTER TABLE "PlaySession" DROP CONSTRAINT "PlaySession_endReason";
ALTER TABLE "PlaySession" ADD CONSTRAINT "PlaySession_endReason" CHECK ("endReason" IN ('user', 'quota', 'max_length', 'trial_over', 'game_not_started', 'game_closed', 'not_verified', 'seat_broken', 'seat_silent', 'disconnected', 'rig_lost', 'boot_failed', 'never_connected', 'account_deleted', 'sweeper'));

-- the lock on the machine was broken: when, and by what
ALTER TABLE "GameLaunch" ADD COLUMN "brokenAt" TIMESTAMPTZ(3), ADD COLUMN "brokenWhy" TEXT;

CREATE OR REPLACE VIEW "SessionReport" AS
SELECT s."id", s."userId", u."name" AS "player", u."email", s."gameSlug", g."title" AS "game", s."launcher",
  s."regionId" AS "region", s."vmName" AS "machine", s."plan", s."trialPassId" IS NOT NULL AS "trial", s."status",
  q."createdAt" AS "queuedAt",
  extract(epoch FROM q."readyAt" - q."createdAt")::float8 AS "queueSeconds",
  s."startedAt",
  extract(epoch FROM s."rigReadyAt" - s."startedAt")::float8 AS "bootSeconds",
  extract(epoch FROM COALESCE(s."connectedAt", s."runningAt") - s."rigReadyAt")::float8 AS "connectSeconds",
  s."runningAt" AS "playedFrom",
  COALESCE(s."playedUntil", s."lastSeenAt") AS "playedUntil",
  extract(epoch FROM COALESCE(s."playedUntil", s."lastSeenAt") - s."runningAt")::float8 AS "playedSeconds",
  s."endedAt", s."endReason", s."failReason", s."secondsLeft",
  s."resolution" AS "startResolution", s."fps" AS "startFps",
  y."measuredSeconds", y."fpsAverage", y."fpsLowest", y."pingAverageMs", y."pingHighestMs", y."lossPercent", y."bitrateKbps",
  y."width", y."height", y."freezes", y."cpuAverage", y."cpuHighest", y."gpuAverage", y."gpuHighest", y."gpuMemHighestMiB", y."gpuTempHighestC",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" = 'session.disconnected') AS "disconnects",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" LIKE 'crash.%') AS "crashes",
  (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND e."type" LIKE 'tamper.%') AS "tamperSignals",
  extract(epoch FROM COALESCE(s."runningAt", s."endedAt") - s."connectedAt")::float8 AS "unpaidSeconds"
FROM "PlaySession" s
JOIN "User" u ON u."id" = s."userId"
JOIN "Game" g ON g."slug" = s."gameSlug"
LEFT JOIN "QueueEntry" q ON q."id" = s."queueEntryId"
LEFT JOIN "SessionQuality" y ON y."sessionId" = s."id";
