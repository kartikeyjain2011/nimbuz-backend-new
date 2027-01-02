import { countedUp } from '../infra/attempts';
import type { PrismaService } from '../prisma/prisma.service';

/** What somebody has to look at: false passes and signatures, a second account, a lock that was touched. */
export const SIGNALS = `(e."type" LIKE 'tamper.%' OR e."type" LIKE 'seat.%' OR e."type" LIKE 'security.%' OR e."type" = 'ownership.refused')`;

/**
 * The system as it is at this moment, for the admins. One picture, read in a few milliseconds; the page asks again every few
 * seconds. Numbers of a stream or a PC that are older than half a minute count as unknown instead of being shown as now.
 */
export async function liveNow(db: PrismaService, environment = process.env.NIMBUS_ENVIRONMENT === 'production' || process.env.NODE_ENV === 'production' ? 'production' : 'local') {
  const [players, waiting, pcs, servers, [today], hours, signals] = await Promise.all([
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      SELECT s."id", s."status", s."userId", u."name" AS "player", u."email", s."plan", s."trialPassId" IS NOT NULL AS "trial", g."title" AS "game", s."gameSlug", s."launcher", l."state" AS "gameState",
        s."startedAt", s."connectedAt", s."runningAt", GREATEST(0, extract(epoch FROM clock_timestamp() - s."runningAt"))::int AS "playedSeconds", s."secondsLeft",
        s."regionId" AS "region", s."vmName" AS "pc", r."tier" AS "pcSize", COALESCE(s."vmNode", r."node") AS "server", COALESCE(s."vmCard", r."card") AS "card",
        d."name" AS "device", a."ip", a."country", a."userAgent", COALESCE(a."n", 0)::int AS "addresses",
        q."fps", q."targetFps", q."width", q."height", q."bitrateKbps", q."lossPercent", q."pingMs", q."jitterMs", q."codec",
        h."gpuPercent", h."encoderPercent", h."gpuMemMiB", h."gpuTempC", h."cpuPercent", h."memoryPercent",
        (SELECT count(*)::int FROM "PlayEvent" e WHERE e."sessionId" = s."id" AND ${SIGNALS}) AS "signals"
      FROM "PlaySession" s JOIN "User" u ON u."id" = s."userId" JOIN "Game" g ON g."slug" = s."gameSlug"
      LEFT JOIN "Rig" r ON r."name" = s."vmName" LEFT JOIN "GameLaunch" l ON l."sessionId" = s."id" LEFT JOIN "Device" d ON d."id" = s."deviceId"
      LEFT JOIN LATERAL (SELECT host(x."ip") AS "ip", x."country", x."userAgent", (SELECT count(DISTINCT y."ip") FROM "ClientAddress" y WHERE y."sessionId" = s."id") AS "n" FROM "ClientAddress" x WHERE x."sessionId" = s."id" ORDER BY x."lastAt" DESC, x."firstAt" DESC LIMIT 1) a ON true
      LEFT JOIN LATERAL (SELECT * FROM "StreamSample" x WHERE x."sessionId" = s."id" AND x."at" > clock_timestamp() - interval '30 seconds' ORDER BY x."at" DESC LIMIT 1) q ON true
      LEFT JOIN LATERAL (SELECT * FROM "HostSample" x WHERE x."sessionId" = s."id" AND x."at" > clock_timestamp() - interval '30 seconds' ORDER BY x."at" DESC LIMIT 1) h ON true
      WHERE s."status" IN ('starting', 'running') ORDER BY s."startedAt" LIMIT 500`),
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      SELECT e."id", e."status", e."userId", u."name" AS "player", e."plan", e."kind", g."title" AS "game", e."regionId" AS "region", extract(epoch FROM clock_timestamp() - e."createdAt")::int AS "waitedSeconds"
      FROM "QueueEntry" e JOIN "User" u ON u."id" = e."userId" JOIN "Game" g ON g."slug" = e."gameSlug" WHERE e."status" IN ('waiting', 'ready') ORDER BY e."createdAt" LIMIT 200`),
    db.$queryRawUnsafe<{ size: string; status: string; n: number }[]>(`SELECT "tier"::text AS "size", "status"::text AS "status", count(*)::int AS "n" FROM "Rig" GROUP BY 1, 2 ORDER BY 1, 2`),
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      SELECT COALESCE("node", 'unknown') AS "server", count(*)::int AS "pcs", count(*) FILTER (WHERE "status" = 'free')::int AS "free", count(*) FILTER (WHERE "sessionId" IS NOT NULL)::int AS "playing", count(DISTINCT "card")::int AS "cards"
      FROM "Rig" WHERE "provider" = 'managed' GROUP BY 1 ORDER BY 1`),
    // the day in India, the same one the traffic numbers use
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      WITH d AS (SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AS "from")
      SELECT (SELECT count(*)::int FROM "PlaySession" s, d WHERE s."startedAt" >= d."from") AS "sessions",
        (SELECT count(DISTINCT s."userId")::int FROM "PlaySession" s, d WHERE s."startedAt" >= d."from") AS "players",
        (SELECT COALESCE(round(sum(extract(epoch FROM COALESCE(s."playedUntil", s."endedAt", clock_timestamp()) - GREATEST(s."runningAt", d."from")))), 0)::int FROM "PlaySession" s, d WHERE s."runningAt" IS NOT NULL AND COALESCE(s."playedUntil", s."endedAt", clock_timestamp()) > d."from") AS "playedSeconds",
        (SELECT count(*)::int FROM "PlaySession" s, d WHERE s."startedAt" >= d."from" AND s."connectedAt" IS NULL AND s."status" IN ('ended', 'failed')) AS "withoutPicture",
        t."peakPlaying", t."peakPlayingAt", t."peakOnline", t."peakOnlineAt"
      FROM d LEFT JOIN "TrafficPeriod" t ON t."unit" = 'day' AND t."dimension" = 'all' AND t."start" = d."from" AND t."environment" = $1 LIMIT 1`, environment),
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      SELECT "start", "peakPlaying", "peakOnline", "peakWaiting", "peakMachines", "starts", round("playedSeconds")::int AS "playedSeconds" FROM "TrafficPeriod"
      WHERE "unit" = 'hour' AND "dimension" = 'all' AND "environment" = $1 AND "start" > now() - interval '24 hours' ORDER BY "start"`, environment),
    db.$queryRawUnsafe<Record<string, unknown>[]>(`
      SELECT e."id", e."at", e."type", e."reason", e."userId", u."name" AS "player", u."email", e."rigName" AS "pc", e."gameSlug", e."sessionId", e."data",
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('ip', host(a."ip"), 'country', a."country", 'times', a."times") ORDER BY a."times" DESC), '[]') FROM "ClientAddress" a WHERE a."eventId" = e."id" OR (e."sessionId" IS NOT NULL AND a."sessionId" = e."sessionId" AND a."via" = 'session')) AS "from"
      FROM "PlayEvent" e LEFT JOIN "User" u ON u."id" = e."userId" WHERE ${SIGNALS} ORDER BY e."seq" DESC LIMIT 25`),
  ]);
  return { at: new Date().toISOString(), players, waiting, pcs, servers, today, hours, signals: await countedUp(db, signals as { type: string; sessionId: string | null; data: unknown }[]) };
}
