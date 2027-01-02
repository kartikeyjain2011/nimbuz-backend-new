-- From which internet address and with which browser somebody played or tried something. Personal data, so it is all in this
-- one table: it goes with the account, after 180 days at the latest, and never into the activity log (that one leaves for Kafka).
CREATE TABLE "ClientAddress" (
    "id" TEXT NOT NULL DEFAULT gen_random_uuid(),
    "via" TEXT NOT NULL,
    "userId" TEXT,
    "sessionId" TEXT,
    "eventId" TEXT,
    "ip" INET NOT NULL,
    "country" TEXT,
    "userAgent" TEXT,
    "firstAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "times" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "ClientAddress_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ClientAddress_via" CHECK ("via" IN ('session', 'stream', 'tamper')),
    CONSTRAINT "ClientAddress_about" CHECK (("via" = 'tamper') = ("eventId" IS NOT NULL) AND ("via" = 'tamper') = ("sessionId" IS NULL)),
    CONSTRAINT "ClientAddress_country" CHECK ("country" ~ '^[A-Z][A-Z0-9]$'),
    CONSTRAINT "ClientAddress_times" CHECK ("times" > 0 AND "lastAt" >= "firstAt")
);
CREATE UNIQUE INDEX "ClientAddress_sessionId_via_ip_key" ON "ClientAddress"("sessionId", "via", "ip");
CREATE UNIQUE INDEX "ClientAddress_eventId_ip_key" ON "ClientAddress"("eventId", "ip");
CREATE INDEX "ClientAddress_userId_lastAt_idx" ON "ClientAddress"("userId", "lastAt");
CREATE INDEX "ClientAddress_ip_idx" ON "ClientAddress"("ip");
CREATE INDEX "ClientAddress_lastAt_idx" ON "ClientAddress"("lastAt");
ALTER TABLE "ClientAddress" ADD CONSTRAINT "ClientAddress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ClientAddress" ADD CONSTRAINT "ClientAddress_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "PlaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ClientAddress" ADD CONSTRAINT "ClientAddress_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "PlayEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One line per session, now also: which server and card, which device, from where. New columns can only come last.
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
  extract(epoch FROM COALESCE(s."runningAt", s."endedAt") - s."connectedAt")::float8 AS "unpaidSeconds",
  s."vmNode" AS "server", s."vmCard" AS "card", d."name" AS "device", d."kind" AS "deviceKind",
  w."ip", w."country", w."userAgent", COALESCE(w.n, 0)::int AS "addresses"
FROM "PlaySession" s
JOIN "User" u ON u."id" = s."userId"
JOIN "Game" g ON g."slug" = s."gameSlug"
LEFT JOIN "QueueEntry" q ON q."id" = s."queueEntryId"
LEFT JOIN "SessionQuality" y ON y."sessionId" = s."id"
LEFT JOIN "Device" d ON d."id" = s."deviceId"
LEFT JOIN LATERAL (
  SELECT host(x."ip") AS "ip", x."country", x."userAgent", (SELECT count(DISTINCT y."ip") FROM "ClientAddress" y WHERE y."sessionId" = s."id") AS n
  FROM "ClientAddress" x WHERE x."sessionId" = s."id" ORDER BY x."lastAt" DESC, x."firstAt" DESC LIMIT 1) w ON true;
