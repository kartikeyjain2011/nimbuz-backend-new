-- Places in line from before the queue wrote down when they were over: closed, but without an end. Anything that counts
-- people took them for still being there.

-- The session a used turn led to: the same player's next one for the same game and region, within minutes.
WITH pair AS (
  SELECT DISTINCT ON (q."id") q."id" AS entry, s."id" AS session
  FROM "QueueEntry" q JOIN "PlaySession" s ON s."userId" = q."userId" AND s."gameSlug" = q."gameSlug" AND s."regionId" = q."regionId" AND s."queueEntryId" IS NULL
    AND s."startedAt" >= COALESCE(q."readyAt", q."createdAt") AND s."startedAt" < COALESCE(q."readyAt", q."createdAt") + interval '10 minutes'
  WHERE q."status" = 'started' AND NOT EXISTS (SELECT 1 FROM "PlaySession" x WHERE x."queueEntryId" = q."id")
  ORDER BY q."id", s."startedAt"),
one AS (SELECT DISTINCT ON (session) session, entry FROM pair ORDER BY session, entry)
UPDATE "PlaySession" s SET "queueEntryId" = one.entry FROM one WHERE s."id" = one.session;

UPDATE "QueueEntry" q SET "endedAt" = GREATEST(s."startedAt", q."createdAt", q."readyAt"), "endReason" = 'started'
FROM "PlaySession" s WHERE s."queueEntryId" = q."id" AND q."status" = 'started' AND q."endedAt" IS NULL;

-- For the others nobody knows when it was over. They end where they were last known to be, so no time is made up.
UPDATE "QueueEntry" SET "endedAt" = GREATEST("createdAt", "readyAt") WHERE "status" NOT IN ('waiting', 'ready') AND "endedAt" IS NULL;

ALTER TABLE "QueueEntry" ADD CONSTRAINT "QueueEntry_closed" CHECK ("status" IN ('waiting', 'ready') OR "endedAt" IS NOT NULL);

-- The history is worked out again from the first day by the next run.
DELETE FROM "TrafficPeriod";
DELETE FROM "TrafficState";
