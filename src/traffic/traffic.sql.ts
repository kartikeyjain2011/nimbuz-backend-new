import type { Tx } from '../prisma/sql';

export type Unit = 'hour' | 'day' | 'week' | 'month';
export type Period = { unit: Unit; start: Date; end: Date };
export type Scope = { environment: string; now: Date; /** count test players and simulated machines: only for testing this */ includeTest: boolean };

/** Hours, days, weeks (from Monday) and months are India's. */
export const ZONE = 'Asia/Kolkata';

/** The periods of a unit that hold any of these moments. */
export async function periodsOf(tx: Tx, unit: Unit, moments: Date[]): Promise<Period[]> {
  if (!moments.length) return [];
  const rows = await tx.$queryRaw<{ start: Date; end: Date }[]>`
    SELECT s AS start, ((s AT TIME ZONE ${ZONE}) + ${'1 ' + unit}::interval) AT TIME ZONE ${ZONE} AS end
    FROM (SELECT DISTINCT date_trunc(${unit}, m, ${ZONE}) AS s FROM jsonb_array_elements_text(${JSON.stringify(moments)}::jsonb) x, LATERAL (SELECT x.value::timestamptz AS m) y) z ORDER BY s`;
  return rows.map((r) => ({ unit, ...r }));
}

/**
 * Works hours out again from the queue, the sessions and the log, and replaces their rows.
 *
 * Peaks are exact. Every stay is a stretch of time [from, until); a person's stretches are joined first, so nobody counts
 * twice. Going through all beginnings and ends in order gives the number present after each one, and the highest of
 * those is the peak. Someone leaving at the very moment another arrives doesn't make two.
 */
export async function computeHours(tx: Tx, periods: Period[], scope: Scope) {
  if (!periods.length) return 0;
  const list = JSON.stringify(periods.map((p) => ({ unit: p.unit, s: p.start, e: p.end })));
  const a = new Date(Math.min(...periods.map((p) => +p.start))), b = new Date(Math.max(...periods.map((p) => +p.end)));
  const { environment, now, includeTest } = scope;
  await tx.$executeRaw`
    DELETE FROM "TrafficPeriod" t USING jsonb_to_recordset(${list}::jsonb) AS p(unit text, s timestamptz)
    WHERE t."environment" = ${environment} AND t."unit" = p.unit AND t."start" = p.s`;
  return tx.$executeRaw`
    WITH p AS MATERIALIZED (SELECT unit, s, e FROM jsonb_to_recordset(${list}::jsonb) AS x(unit text, s timestamptz, e timestamptz)),
    q AS MATERIALIZED (
      SELECT x."id", x."userId", x."regionId", x."plan"::text AS plan, x."gameSlug" AS game, x."createdAt", x."readyAt", x."endedAt", x."endReason"
      FROM "QueueEntry" x JOIN "User" u ON u."id" = x."userId"
      WHERE x."createdAt" < LEAST(${b}::timestamptz, ${now}::timestamptz) AND (x."endedAt" IS NULL OR x."endedAt" >= ${a}) AND (${includeTest} OR NOT u."isTest")),
    s AS MATERIALIZED (
      SELECT x."id", COALESCE(x."queueEntryId", x."id") AS place, x."userId", x."regionId", x."plan"::text AS plan, x."gameSlug" AS game, x."startedAt", x."runningAt", x."playedUntil", x."endedAt",
        x."status" = 'failed' OR x."endReason" IN ('boot_failed', 'rig_lost') AS failed
      FROM "PlaySession" x JOIN "User" u ON u."id" = x."userId"
      WHERE x."startedAt" < LEAST(${b}::timestamptz, ${now}::timestamptz) AND (x."endedAt" IS NULL OR x."endedAt" >= ${a}) AND (${includeTest} OR NOT u."isTest")),

    -- where everyone was, and for how long
    stay AS (
      SELECT 'waiting' AS kind, "userId" AS person, "id" AS place, "regionId" AS region, plan, game, "createdAt" AS f, COALESCE("readyAt", "endedAt", ${now}) AS t FROM q
      UNION ALL SELECT 'called', "userId", "id", "regionId", plan, game, "readyAt", COALESCE("endedAt", ${now}) FROM q WHERE "readyAt" IS NOT NULL
      UNION ALL SELECT 'session', "userId", place, "regionId", plan, game, "startedAt", COALESCE("endedAt", ${now}) FROM s
      UNION ALL SELECT 'playing', "userId", place, "regionId", plan, game, "runningAt", COALESCE("playedUntil", "endedAt", ${now}) FROM s WHERE "runningAt" IS NOT NULL),
    cut AS (
      SELECT p.unit, p.s, m.metric, d.dimension, d.value, m.who, tstzrange(GREATEST(y.f, p.s), LEAST(y.t, p.e, ${now})) AS r
      FROM p
      JOIN stay y ON y.f < LEAST(p.e, ${now}) AND y.t > p.s AND y.f < y.t
      CROSS JOIN LATERAL (VALUES
        ('online', y.person, y.kind <> 'playing'), ('waiting', y.person, y.kind = 'waiting'), ('playing', y.person, y.kind = 'playing'),
        ('machines', y.place, y.kind IN ('called', 'session'))) AS m(metric, who, counts)
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', y.region), ('plan', y.plan), ('game', y.game)) AS d(dimension, value)
      WHERE m.counts
      UNION ALL
      SELECT p.unit, p.s, 'there', d.dimension, d.value, g."rigName", tstzrange(GREATEST(g."from", p.s), LEAST(COALESCE(g."until", ${now}), p.e, ${now}))
      FROM p
      JOIN "RigShift" g ON g."from" < LEAST(p.e, ${now}) AND COALESCE(g."until", ${now}) > GREATEST(p.s, g."from") AND (${includeTest} OR g."provider" <> 'simulated')
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', g."regionId")) AS d(dimension, value)),
    joined AS MATERIALIZED (
      SELECT unit, s, metric, dimension, value, who, unnest(range_agg(r)) AS r FROM cut WHERE NOT isempty(r) GROUP BY unit, s, metric, dimension, value, who),
    level AS (
      SELECT unit, s, metric, dimension, value, at, sum(d) OVER (PARTITION BY unit, s, metric, dimension, value ORDER BY at, d ROWS UNBOUNDED PRECEDING) AS n
      FROM (SELECT *, lower(r) AS at, 1 AS d FROM joined UNION ALL SELECT *, upper(r), -1 FROM joined) x),
    peak AS (SELECT DISTINCT ON (unit, s, metric, dimension, value) unit, s, metric, dimension, value, n::int AS n, at FROM level ORDER BY unit, s, metric, dimension, value, n DESC, at),
    amount AS (SELECT unit, s, metric, dimension, value, round(sum(extract(epoch FROM upper(r) - lower(r))), 3)::float8 AS seconds FROM joined GROUP BY 1, 2, 3, 4, 5),

    -- what happened
    fact AS (
      SELECT 'join' AS kind, "userId" AS person, "regionId" AS region, plan, game, "createdAt" AS at, NULL::float8 AS wait FROM q
      UNION ALL SELECT 'called', "userId", "regionId", plan, game, "readyAt", extract(epoch FROM "readyAt" - "createdAt")::float8 FROM q WHERE "readyAt" IS NOT NULL
      UNION ALL SELECT 'left', "userId", "regionId", plan, game, "endedAt", NULL FROM q WHERE "readyAt" IS NULL AND "endReason" IN ('left', 'away')
      UNION ALL SELECT 'missed', "userId", "regionId", plan, game, "endedAt", NULL FROM q WHERE "endReason" = 'not_started'
      UNION ALL SELECT 'start', "userId", "regionId", plan, game, "startedAt", NULL FROM s
      UNION ALL SELECT 'play', "userId", "regionId", plan, game, "runningAt", NULL FROM s WHERE "runningAt" IS NOT NULL
      UNION ALL SELECT 'failed', "userId", "regionId", plan, game, "endedAt", NULL FROM s WHERE failed
      UNION ALL SELECT CASE e."type" WHEN 'auth.login' THEN 'login' ELSE 'refused' END, e."userId", e."regionId", e."data"->>'plan', e."gameSlug", e."at", NULL
        FROM "PlayEvent" e JOIN "User" u ON u."id" = e."userId"
        WHERE e."type" IN ('auth.login', 'queue.refused') AND e."at" >= ${a} AND e."at" < ${b} AND (${includeTest} OR NOT u."isTest")
      UNION ALL SELECT 'signup', u."id", NULL, NULL, NULL, u."createdAt", NULL FROM "User" u WHERE u."createdAt" >= ${a} AND u."createdAt" < ${b} AND (${includeTest} OR NOT u."isTest")),
    happened AS MATERIALIZED (
      SELECT p.unit, p.s, d.dimension, d.value, f.kind, f.person, f.wait
      FROM p JOIN fact f ON f.at >= p.s AND f.at < p.e AND f.at <= ${now}
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', f.region), ('plan', f.plan), ('game', f.game)) AS d(dimension, value)
      WHERE d.value IS NOT NULL),
    counts AS (
      SELECT unit, s, dimension, value,
        count(*) FILTER (WHERE kind = 'join')::int AS joins, count(*) FILTER (WHERE kind = 'start')::int AS starts, count(*) FILTER (WHERE kind = 'play')::int AS plays,
        count(*) FILTER (WHERE kind = 'failed')::int AS failed, count(*) FILTER (WHERE kind = 'refused')::int AS refused, count(*) FILTER (WHERE kind = 'left')::int AS left_waiting,
        count(*) FILTER (WHERE kind = 'missed')::int AS missed, count(*) FILTER (WHERE kind = 'called')::int AS called, count(*) FILTER (WHERE kind = 'signup')::int AS sign_ups,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY wait) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY wait) AS p90, max(wait) AS longest
      FROM happened GROUP BY 1, 2, 3, 4),

    -- different people, counted for each period and split on its own: they can't be added up
    people AS (
      SELECT unit, s, dimension, value, who AS person, metric = 'playing' AS played FROM joined WHERE metric IN ('online', 'playing')
      UNION SELECT unit, s, dimension, value, person, false FROM happened WHERE kind IN ('login', 'signup', 'refused')),
    first_play AS (SELECT x."userId" AS person, min(x."runningAt") AS at FROM "PlaySession" x WHERE x."runningAt" IS NOT NULL AND x."userId" IN (SELECT person FROM people WHERE played) GROUP BY 1),
    unique_people AS (
      SELECT o.unit, o.s, o.dimension, o.value, count(DISTINCT o.person)::int AS users, count(DISTINCT o.person) FILTER (WHERE o.played)::int AS players,
        count(DISTINCT o.person) FILTER (WHERE o.played AND f.at >= o.s)::int AS new_players
      FROM people o LEFT JOIN first_play f ON f.person = o.person GROUP BY 1, 2, 3, 4),

    -- an hour without anyone is a zero, not a gap
    rows AS (
      SELECT unit, s, 'all' AS dimension, '' AS value FROM p
      UNION SELECT unit, s, dimension, value FROM peak UNION SELECT unit, s, dimension, value FROM counts UNION SELECT unit, s, dimension, value FROM unique_people)
    INSERT INTO "TrafficPeriod" ("environment", "unit", "start", "end", "dimension", "value", "complete",
      "peakOnline", "peakOnlineAt", "peakPlaying", "peakPlayingAt", "peakWaiting", "peakWaitingAt", "peakMachines", "peakMachinesAt",
      "machinesMost", "machineSeconds", "machineSecondsAvailable", "users", "players", "newPlayers", "signUps", "playedSeconds",
      "joins", "starts", "plays", "failed", "refused", "leftWaiting", "missedTurn", "called", "waitMedian", "waitP90", "waitLongest", "computedAt")
    SELECT ${environment}, r.unit, r.s, p.e, r.dimension, r.value, p.e <= ${now},
      COALESCE(o.n, 0), o.at, COALESCE(y.n, 0), y.at, COALESCE(w.n, 0), w.at, COALESCE(m.n, 0), m.at,
      CASE WHEN r.dimension IN ('all', 'region') THEN t.n END, COALESCE(ma.seconds, 0), CASE WHEN r.dimension IN ('all', 'region') THEN ta.seconds END,
      COALESCE(u.users, 0), COALESCE(u.players, 0), COALESCE(u.new_players, 0), CASE WHEN r.dimension = 'all' THEN COALESCE(c.sign_ups, 0) END, COALESCE(ya.seconds, 0),
      COALESCE(c.joins, 0), COALESCE(c.starts, 0), COALESCE(c.plays, 0), COALESCE(c.failed, 0), COALESCE(c.refused, 0), COALESCE(c.left_waiting, 0), COALESCE(c.missed, 0), COALESCE(c.called, 0),
      c.median, c.p90, c.longest, clock_timestamp()
    FROM rows r JOIN p USING (unit, s)
    LEFT JOIN peak o ON (o.unit, o.s, o.dimension, o.value, o.metric) = (r.unit, r.s, r.dimension, r.value, 'online')
    LEFT JOIN peak y ON (y.unit, y.s, y.dimension, y.value, y.metric) = (r.unit, r.s, r.dimension, r.value, 'playing')
    LEFT JOIN peak w ON (w.unit, w.s, w.dimension, w.value, w.metric) = (r.unit, r.s, r.dimension, r.value, 'waiting')
    LEFT JOIN peak m ON (m.unit, m.s, m.dimension, m.value, m.metric) = (r.unit, r.s, r.dimension, r.value, 'machines')
    LEFT JOIN peak t ON (t.unit, t.s, t.dimension, t.value, t.metric) = (r.unit, r.s, r.dimension, r.value, 'there')
    LEFT JOIN amount ya ON (ya.unit, ya.s, ya.dimension, ya.value, ya.metric) = (r.unit, r.s, r.dimension, r.value, 'playing')
    LEFT JOIN amount ma ON (ma.unit, ma.s, ma.dimension, ma.value, ma.metric) = (r.unit, r.s, r.dimension, r.value, 'machines')
    LEFT JOIN amount ta ON (ta.unit, ta.s, ta.dimension, ta.value, ta.metric) = (r.unit, r.s, r.dimension, r.value, 'there')
    LEFT JOIN counts c ON (c.unit, c.s, c.dimension, c.value) = (r.unit, r.s, r.dimension, r.value)
    LEFT JOIN unique_people u ON (u.unit, u.s, u.dimension, u.value) = (r.unit, r.s, r.dimension, r.value)`;
}

/**
 * Days, weeks and months, from their hours. An hour's peak counts everyone who was there in it, whenever they came, so
 * the highest hour is the peak of the whole period, to the millisecond. What can't be put together from hours is asked
 * again from the source: different people (someone may come in many hours) and the middle of all waits.
 */
export async function computeLonger(tx: Tx, periods: Period[], scope: Scope) {
  if (!periods.length) return 0;
  const list = JSON.stringify(periods.map((p) => ({ unit: p.unit, s: p.start, e: p.end })));
  const a = new Date(Math.min(...periods.map((p) => +p.start))), b = new Date(Math.max(...periods.map((p) => +p.end)));
  const { environment, now, includeTest } = scope;
  await tx.$executeRaw`
    DELETE FROM "TrafficPeriod" t USING jsonb_to_recordset(${list}::jsonb) AS p(unit text, s timestamptz)
    WHERE t."environment" = ${environment} AND t."unit" = p.unit AND t."start" = p.s`;
  return tx.$executeRaw`
    WITH p AS MATERIALIZED (SELECT unit, s, e FROM jsonb_to_recordset(${list}::jsonb) AS x(unit text, s timestamptz, e timestamptz)),
    h AS MATERIALIZED (
      SELECT p.unit AS u, p.s, t.* FROM p JOIN "TrafficPeriod" t ON t."environment" = ${environment} AND t."unit" = 'hour' AND t."start" >= p.s AND t."start" < p.e),
    top AS MATERIALIZED (
      SELECT DISTINCT ON (u, s, dimension, value, v.metric) u, s, dimension, value, v.metric, v.n, v.at
      FROM h, LATERAL (VALUES ('online', "peakOnline", "peakOnlineAt"), ('playing', "peakPlaying", "peakPlayingAt"), ('waiting', "peakWaiting", "peakWaitingAt"), ('machines', "peakMachines", "peakMachinesAt")) v(metric, n, at)
      WHERE v.n > 0 ORDER BY u, s, dimension, value, v.metric, v.n DESC, v.at),
    peak AS (
      SELECT u, s, dimension, value,
        max(n) FILTER (WHERE metric = 'online') AS online, max(at) FILTER (WHERE metric = 'online') AS online_at, max(n) FILTER (WHERE metric = 'playing') AS playing, max(at) FILTER (WHERE metric = 'playing') AS playing_at,
        max(n) FILTER (WHERE metric = 'waiting') AS waiting, max(at) FILTER (WHERE metric = 'waiting') AS waiting_at, max(n) FILTER (WHERE metric = 'machines') AS machines, max(at) FILTER (WHERE metric = 'machines') AS machines_at
      FROM top GROUP BY 1, 2, 3, 4),
    total AS (
      SELECT u, s, dimension, value, max("machinesMost") AS most, round(sum("machineSeconds")::numeric, 3)::float8 AS used, round(sum("machineSecondsAvailable")::numeric, 3)::float8 AS available, sum("signUps")::int AS sign_ups, round(sum("playedSeconds")::numeric, 3)::float8 AS played,
        sum("joins")::int AS joins, sum("starts")::int AS starts, sum("plays")::int AS plays, sum("failed")::int AS failed, sum("refused")::int AS refused, sum("leftWaiting")::int AS left_waiting, sum("missedTurn")::int AS missed, sum("called")::int AS called
      FROM h GROUP BY 1, 2, 3, 4),

    q AS MATERIALIZED (
      SELECT x."userId" AS person, x."regionId" AS region, x."plan"::text AS plan, x."gameSlug" AS game, x."createdAt" AS f, COALESCE(x."endedAt", ${now}) AS t, x."readyAt" AS ready
      FROM "QueueEntry" x JOIN "User" u ON u."id" = x."userId"
      WHERE x."createdAt" < LEAST(${b}::timestamptz, ${now}::timestamptz) AND (x."endedAt" IS NULL OR x."endedAt" >= ${a}) AND (${includeTest} OR NOT u."isTest")),
    here AS (
      SELECT person, region, plan, game, f, t, false AS playing FROM q
      UNION ALL
      SELECT x."userId", x."regionId", x."plan"::text, x."gameSlug", v.f, v.t, v.playing
      FROM "PlaySession" x JOIN "User" u ON u."id" = x."userId"
      CROSS JOIN LATERAL (VALUES (x."startedAt", COALESCE(x."endedAt", ${now}), false), (x."runningAt", COALESCE(x."playedUntil", x."endedAt", ${now}), true)) AS v(f, t, playing)
      WHERE x."startedAt" < LEAST(${b}::timestamptz, ${now}::timestamptz) AND (x."endedAt" IS NULL OR x."endedAt" >= ${a}) AND (${includeTest} OR NOT u."isTest")),
    person AS MATERIALIZED (
      SELECT DISTINCT p.unit AS u, p.s, d.dimension, d.value, y.person, y.playing
      FROM p JOIN here y ON y.f < LEAST(p.e, ${now}) AND y.t > p.s AND y.f < y.t
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', y.region), ('plan', y.plan), ('game', y.game)) AS d(dimension, value)
      UNION
      SELECT p.unit, p.s, d.dimension, d.value, e."userId", false
      FROM p JOIN "PlayEvent" e ON e."type" IN ('auth.login', 'queue.refused') AND e."at" >= p.s AND e."at" < p.e AND e."at" <= ${now} JOIN "User" u ON u."id" = e."userId" AND (${includeTest} OR NOT u."isTest")
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', e."regionId"), ('plan', e."data"->>'plan'), ('game', e."gameSlug")) AS d(dimension, value) WHERE d.value IS NOT NULL
      UNION
      SELECT p.unit, p.s, 'all', '', u."id", false FROM p JOIN "User" u ON u."createdAt" >= p.s AND u."createdAt" < p.e AND u."createdAt" <= ${now} AND (${includeTest} OR NOT u."isTest")),
    first_play AS (SELECT x."userId" AS person, min(x."runningAt") AS at FROM "PlaySession" x WHERE x."runningAt" IS NOT NULL AND x."userId" IN (SELECT person FROM person WHERE playing) GROUP BY 1),
    people AS (
      SELECT o.u, o.s, o.dimension, o.value, count(DISTINCT o.person)::int AS users, count(DISTINCT o.person) FILTER (WHERE o.playing)::int AS players, count(DISTINCT o.person) FILTER (WHERE o.playing AND f.at >= o.s)::int AS new_players
      FROM person o LEFT JOIN first_play f ON f.person = o.person GROUP BY 1, 2, 3, 4),
    waits AS (
      SELECT p.unit AS u, p.s, d.dimension, d.value, percentile_cont(0.5) WITHIN GROUP (ORDER BY y.wait) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY y.wait) AS p90, max(y.wait) AS longest
      FROM p JOIN (SELECT *, extract(epoch FROM ready - f)::float8 AS wait FROM q WHERE ready <= ${now}) y ON y.ready >= p.s AND y.ready < p.e
      CROSS JOIN LATERAL (VALUES ('all', ''), ('region', y.region), ('plan', y.plan), ('game', y.game)) AS d(dimension, value) GROUP BY 1, 2, 3, 4)
    INSERT INTO "TrafficPeriod" ("environment", "unit", "start", "end", "dimension", "value", "complete",
      "peakOnline", "peakOnlineAt", "peakPlaying", "peakPlayingAt", "peakWaiting", "peakWaitingAt", "peakMachines", "peakMachinesAt",
      "machinesMost", "machineSeconds", "machineSecondsAvailable", "users", "players", "newPlayers", "signUps", "playedSeconds",
      "joins", "starts", "plays", "failed", "refused", "leftWaiting", "missedTurn", "called", "waitMedian", "waitP90", "waitLongest", "computedAt")
    SELECT ${environment}, t.u, t.s, p.e, t.dimension, t.value, p.e <= ${now},
      COALESCE(k.online, 0), k.online_at, COALESCE(k.playing, 0), k.playing_at, COALESCE(k.waiting, 0), k.waiting_at, COALESCE(k.machines, 0), k.machines_at,
      t.most, t.used, t.available, COALESCE(n.users, 0), COALESCE(n.players, 0), COALESCE(n.new_players, 0), t.sign_ups, t.played,
      t.joins, t.starts, t.plays, t.failed, t.refused, t.left_waiting, t.missed, t.called, w.median, w.p90, w.longest, clock_timestamp()
    FROM total t JOIN p ON p.unit = t.u AND p.s = t.s
    LEFT JOIN peak k ON (k.u, k.s, k.dimension, k.value) = (t.u, t.s, t.dimension, t.value)
    LEFT JOIN people n ON (n.u, n.s, n.dimension, n.value) = (t.u, t.s, t.dimension, t.value)
    LEFT JOIN waits w ON (w.u, w.s, w.dimension, w.value) = (t.u, t.s, t.dimension, t.value)`;
}

/**
 * Moments whose hours have to be worked out again: every hour since then, and all hours of whatever ended since. While a
 * stay is open its past hours are right already; only its end can still change them (hours count up to when the player
 * was last there).
 */
export async function changedHours(tx: Tx, since: Date, now: Date): Promise<Date[]> {
  const rows = await tx.$queryRaw<{ h: Date }[]>`
    WITH touched AS (
      SELECT "createdAt" AS f, "endedAt" AS t FROM "QueueEntry" WHERE "endedAt" >= ${since}
      UNION ALL SELECT "startedAt", "endedAt" FROM "PlaySession" WHERE "endedAt" >= ${since}
      -- somebody we only heard of now belongs to the hour they signed up in
      UNION ALL SELECT u."createdAt", u."createdAt" FROM "PlayEvent" e JOIN "User" u ON u."id" = e."userId" WHERE e."type" = 'user.created' AND e."at" >= ${since} AND u."createdAt" >= (SELECT min("firstHour") FROM "TrafficState")
      UNION ALL SELECT ${since}::timestamptz, ${now}::timestamptz)
    SELECT DISTINCT h FROM touched, LATERAL generate_series(date_trunc('hour', f, ${ZONE}), LEAST(t, ${now}), interval '1 hour') AS h ORDER BY h`;
  return rows.map((r) => r.h);
}

/** When the first thing happened that counts; null = nobody was here yet. */
export async function firstMoment(tx: Tx, includeTest: boolean): Promise<Date | null> {
  const [r] = await tx.$queryRaw<{ at: Date | null }[]>`
    SELECT LEAST(
      (SELECT min(x."createdAt") FROM "QueueEntry" x JOIN "User" u ON u."id" = x."userId" WHERE ${includeTest} OR NOT u."isTest"),
      (SELECT min(x."startedAt") FROM "PlaySession" x JOIN "User" u ON u."id" = x."userId" WHERE ${includeTest} OR NOT u."isTest"),
      (SELECT min(x."at") FROM "PlayEvent" x JOIN "User" u ON u."id" = x."userId" WHERE x."type" IN ('auth.login', 'queue.refused') AND (${includeTest} OR NOT u."isTest")),
      (SELECT min(u."createdAt") FROM "User" u WHERE ${includeTest} OR NOT u."isTest")) AS at`;
  return r.at;
}

