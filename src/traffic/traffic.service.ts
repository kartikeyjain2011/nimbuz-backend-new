import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Gauge } from 'prom-client';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../prisma/sql';
import { capacity, type Arrival } from './capacity';
import { changedHours, computeHours, computeLonger, firstMoment, periodsOf, ZONE, type Scope, type Unit } from './traffic.sql';

const MINUTE = 60_000, DAY = 86_400_000;
/** Looked at again on every run: a change that was being saved while the last run was reading. */
const OVERLAP_MS = 5 * MINUTE;
const LONG_EVERY_MS = 10 * MINUTE;
/** Fewer players than this in a split say more about them than about traffic. */
const ENOUGH_PLAYERS = 5;
/** Days of history before a pattern can be trusted: two of every hour's weekdays and weekends, then six of every weekday. */
const PATTERN_DAYS = { daily: 14, weekly: 42 };

export type ReportQuery = { days: number; waitMinutes: number; share: number };

/**
 * When Nimbus is used, by how many people, and how many machines that takes.
 *   refresh()  every minute: works out the hours, days, weeks and months that changed (traffic.sql.ts). Any API process
 *              can do it; a lock lets one at a time, and doing it twice gives the same rows
 *   /metrics   how many are here at this moment, for live graphs. Read from the database: every process says the same,
 *              so use max by (state, region) and never sum over processes
 *   report()   peak hours, busiest days, trend, and machines needed
 */
@Injectable()
export class TrafficService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(TrafficService.name);
  readonly environment: 'local' | 'production';
  private readonly includeTest: boolean;
  private readonly every: number;
  private readonly turnaround: number;
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private closing = false;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    metrics: MetricsService,
  ) {
    const said = config.get<string>('NIMBUS_ENVIRONMENT');
    this.environment = said === 'production' || said === 'local' ? said : config.get('NODE_ENV') === 'production' ? 'production' : 'local';
    this.includeTest = config.get('TRAFFIC_INCLUDE_TEST') === 'true';
    this.every = Number(config.get('TRAFFIC_EVERY_SECONDS') ?? 60) * 1000;
    this.turnaround = Number(config.get('TRAFFIC_TURNAROUND_SECONDS') ?? 60);
    this.liveNumbers(metrics);
  }

  onApplicationBootstrap() {
    const next = () => {
      this.timer = setTimeout(() => {
        this.running = this.refresh()
          .catch((e: Error) => this.log.error(`traffic: ${e.message.split('\n').at(-1)}`))
          .finally(() => !this.closing && next());
      }, this.every);
    };
    if (this.every > 0) next();
  }

  async onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
    await this.running;
  }

  /** `all`: from the first day on, for example after marking someone as a test player. Null = another process is at it. */
  refresh(opts: { all?: boolean; now?: Date } = {}) {
    return this.prisma.$transaction(
      async (tx) => {
        // held until this transaction ends, so it also works through a connection pooler
        const [{ mine, clock }] = await tx.$queryRaw<{ mine: boolean; clock: Date }[]>`SELECT pg_try_advisory_xact_lock(hashtext('nimbus:traffic')) AS mine, clock_timestamp()::timestamptz(3) AS clock`;
        if (!mine) return null;
        const now = opts.now ?? clock;
        const scope: Scope = { environment: this.environment, now, includeTest: this.includeTest };
        const state = await tx.trafficState.findUnique({ where: { environment: this.environment } });
        const known = !state || opts.all ? await firstMoment(tx, this.includeTest) : null;
        const first = !state || opts.all ? (known && known < now ? known : now) : null;
        const long = first !== null || +now - +state!.longPeriodsAt >= LONG_EVERY_MS;
        const hours = first ? await this.hoursBetween(tx, first, now) : await changedHours(tx, new Date(+state!.doneUntil - OVERLAP_MS), now);
        const forLong = !long ? [] : first ? hours : await changedHours(tx, new Date(+state!.longPeriodsAt - OVERLAP_MS), now);
        let rows = 0;
        // hours first: the longer ones are put together from them
        for (const [unit, moments, at] of [['hour', hours, 240], ['day', hours, 31], ['week', forLong, 8], ['month', forLong, 2]] as [Unit, Date[], number][]) {
          const periods = await periodsOf(tx, unit, moments);
          for (let i = 0; i < periods.length; i += at) rows += await (unit === 'hour' ? computeHours : computeLonger)(tx, periods.slice(i, i + at), scope);
        }
        const firstHour = first ? hours[0] : state!.firstHour;
        const next = { doneUntil: now, firstHour, longPeriodsAt: long ? now : state!.longPeriodsAt, ranAt: now };
        await tx.trafficState.upsert({ where: { environment: this.environment }, create: { environment: this.environment, ...next }, update: next });
        return { hours: hours.length, rows };
      },
      { timeout: opts.all ? 10 * MINUTE : 2 * MINUTE },
    );
  }

  private async hoursBetween(tx: Tx, from: Date, to: Date) {
    return (await tx.$queryRaw<{ h: Date }[]>`SELECT generate_series(date_trunc('hour', ${from}::timestamptz, ${ZONE}), ${to}::timestamptz, interval '1 hour') AS h`).map((r) => r.h);
  }

  /* ---------- right now ---------- */

  /** People and machines at this moment, per region. A person is in exactly one state, so the states add up to who is online. */
  live(db: Tx = this.prisma) {
    return db.$queryRaw<{ region: string; waiting: number; called: number; starting: number; playing: number; machines: number; inUse: number }[]>`
      SELECT r."id" AS region,
        (SELECT count(*) FROM "QueueEntry" q JOIN "User" u ON u."id" = q."userId" WHERE q."regionId" = r."id" AND q."status" = 'waiting' AND (${this.includeTest} OR NOT u."isTest"))::int AS waiting,
        (SELECT count(*) FROM "QueueEntry" q JOIN "User" u ON u."id" = q."userId" WHERE q."regionId" = r."id" AND q."status" = 'ready' AND (${this.includeTest} OR NOT u."isTest"))::int AS called,
        (SELECT count(*) FROM "PlaySession" s JOIN "User" u ON u."id" = s."userId" WHERE s."regionId" = r."id" AND s."status" IN ('starting', 'running') AND s."runningAt" IS NULL AND (${this.includeTest} OR NOT u."isTest"))::int AS starting,
        (SELECT count(*) FROM "PlaySession" s JOIN "User" u ON u."id" = s."userId" WHERE s."regionId" = r."id" AND s."status" IN ('starting', 'running') AND s."runningAt" IS NOT NULL AND (${this.includeTest} OR NOT u."isTest"))::int AS playing,
        (SELECT count(*) FROM "Rig" g WHERE g."regionId" = r."id" AND g."status" <> 'offline' AND (${this.includeTest} OR g."provider" <> 'simulated'))::int AS machines,
        (SELECT count(*) FROM "Rig" g WHERE g."regionId" = r."id" AND g."status" IN ('held', 'in_use') AND (${this.includeTest} OR g."provider" <> 'simulated'))::int AS "inUse"
      FROM "Region" r WHERE r."online" ORDER BY r."id"`;
  }

  /** Totals only. Which player it is never becomes a label. */
  private liveNumbers({ registry }: MetricsService) {
    const machines = new Gauge({ name: 'nimbus_traffic_machines', help: 'Machines that are there and machines in use. The same from every API process: max by (state, region)', labelNames: ['environment', 'region', 'state'], registers: [registry] });
    const people: Gauge = new Gauge({
      name: 'nimbus_traffic_people',
      help: 'Signed-in people here now: waiting, called, starting or playing; together that is who is online. Without test players. The same from every API process: max by (state, region), then sum',
      labelNames: ['environment', 'region', 'state'],
      registers: [registry],
      collect: async () => {
        // a slow database must not hold /metrics up: the last numbers are sent then
        const rows = await Promise.race([this.live().catch((e: Error) => void this.log.warn(`live traffic: ${e.message.split('\n').at(-1)}`)), new Promise<void>((r) => setTimeout(r, 2_000).unref())]);
        if (!rows) return;
        for (const g of [people, machines]) g.reset();
        for (const { region, machines: there, inUse, ...states } of rows) {
          for (const [state, n] of Object.entries(states)) people.set({ environment: this.environment, region, state }, n);
          machines.set({ environment: this.environment, region, state: 'there' }, there);
          machines.set({ environment: this.environment, region, state: 'in_use' }, inUse);
        }
      },
    });
  }

  /* ---------- for the admin ---------- */

  history(q: { unit: Unit; dimension: string; from?: Date; to?: Date; take: number }) {
    return this.prisma.trafficPeriod.findMany({
      where: { environment: this.environment, unit: q.unit, dimension: q.dimension, start: { ...(q.from && { gte: q.from }), ...(q.to && { lt: q.to }) }, ...(q.dimension !== 'all' && { players: { gte: ENOUGH_PLAYERS } }) },
      orderBy: [{ start: 'desc' }, { value: 'asc' }],
      take: q.take,
      omit: { environment: true },
    });
  }

  async report({ days, waitMinutes, share }: ReportQuery) {
    const now = new Date(), from = new Date(+now - days * DAY);
    const [state, live, top, byHour, byWeekday, daysTop, recent, uniques, windows, splits] = await Promise.all([
      this.prisma.trafficState.findUnique({ where: { environment: this.environment } }),
      this.live(),
      this.prisma.$queryRaw<{ what: string; n: number; at: Date }[]>`
        SELECT DISTINCT ON (v.what) v.what, v.n, v.at FROM "TrafficPeriod" t, LATERAL (VALUES ('online', t."peakOnline", t."peakOnlineAt"), ('playing', t."peakPlaying", t."peakPlayingAt"), ('waiting', t."peakWaiting", t."peakWaitingAt"), ('machines', t."peakMachines", t."peakMachinesAt")) v(what, n, at)
        WHERE t."environment" = ${this.environment} AND t."unit" = 'hour' AND t."dimension" = 'all' AND t."start" >= ${from} AND v.n > 0 ORDER BY v.what, v.n DESC, v.at`,
      this.prisma.$queryRaw<{ hour: number; averagePeak: number; highest: number; hours: number }[]>`
        SELECT extract(hour FROM "start" AT TIME ZONE ${ZONE})::int AS hour, round(avg("peakOnline"), 2)::float8 AS "averagePeak", max("peakOnline") AS highest, count(*)::int AS hours
        FROM "TrafficPeriod" WHERE "environment" = ${this.environment} AND "unit" = 'hour' AND "dimension" = 'all' AND "complete" AND "start" >= ${from} GROUP BY 1 ORDER BY 2 DESC, 3 DESC, 1`,
      this.prisma.$queryRaw<{ weekday: string; averagePeak: number; averagePlayers: number; days: number }[]>`
        SELECT trim(to_char("start" AT TIME ZONE ${ZONE}, 'Day')) AS weekday, round(avg("peakOnline"), 2)::float8 AS "averagePeak", round(avg("players"), 2)::float8 AS "averagePlayers", count(*)::int AS days
        FROM "TrafficPeriod" WHERE "environment" = ${this.environment} AND "unit" = 'day' AND "dimension" = 'all' AND "complete" AND "start" >= ${from} GROUP BY 1 ORDER BY 2 DESC, 3 DESC`,
      this.prisma.trafficPeriod.findMany({ where: { environment: this.environment, unit: 'day', dimension: 'all', start: { gte: from }, users: { gt: 0 } }, orderBy: [{ peakOnline: 'desc' }, { players: 'desc' }, { start: 'desc' }], take: 5 }),
      this.prisma.trafficPeriod.findMany({ where: { environment: this.environment, unit: 'day', dimension: 'all', complete: true }, orderBy: { start: 'desc' }, take: 14 }),
      this.prisma.$queryRaw<{ unit: Unit; users: number; players: number; newPlayers: number }[]>`
        SELECT DISTINCT ON ("unit") "unit", "users", "players", "newPlayers" FROM "TrafficPeriod" WHERE "environment" = ${this.environment} AND "dimension" = 'all' AND "start" <= ${now} ORDER BY "unit", "start" DESC`,
      this.playersIn([[new Date(+now - 7 * DAY), now], [new Date(+now - 14 * DAY), new Date(+now - 7 * DAY)], [from, now]]),
      this.prisma.$queryRaw<{ dimension: string; value: string; players: number; hours: number }[]>`
        SELECT "dimension", "value", max("players") AS players, round(sum("playedSeconds")::numeric / 3600, 1)::float8 AS hours FROM "TrafficPeriod"
        WHERE "environment" = ${this.environment} AND "unit" = 'month' AND "dimension" <> 'all' AND "end" > ${from} GROUP BY 1, 2 HAVING max("players") >= ${ENOUGH_PLAYERS} ORDER BY 1, 3 DESC`,
    ]);
    const observed = state ? Math.floor((+now - Math.max(+state.firstHour, +from)) / DAY) : 0, since = state ? Math.floor((+now - +state.firstHour) / DAY) : 0;
    const peak = (what: string) => { const p = top.find((t) => t.what === what); return { most: p?.n ?? 0, at: p?.at?.toISOString() ?? null, india: p?.at ? india(p.at) : null }; };
    const [week, before] = [recent.slice(0, 7), recent.slice(7, 14)];
    const change = (a: number, b: number) => (b > 0 ? Math.round(((a - b) / b) * 1000) / 10 : null);
    const hours = (rows: typeof recent) => Math.round(rows.reduce((n, d) => n + d.playedSeconds, 0) / 360) / 10;
    const most = (rows: typeof recent) => rows.reduce((n, d) => Math.max(n, d.peakOnline), 0);
    const regions = await this.machinesNeeded(from, now, live, { waitMinutes, share });
    const sessions = await this.prisma.trafficPeriod.aggregate({ where: { environment: this.environment, unit: 'hour', dimension: 'all', start: { gte: from } }, _sum: { joins: true, plays: true, refused: true, leftWaiting: true } });
    const ready = (need: number) => ({ canBeTrusted: since >= need, needsDays: need, from: state ? new Date(+state.firstHour + need * DAY).toISOString().slice(0, 10) : null });
    return {
      environment: this.environment,
      zone: ZONE,
      updatedAt: state?.ranAt ?? null,
      basis: {
        since: state?.firstHour ?? null, days: observed, players: windows[2], joins: sessions._sum.joins ?? 0, sessionsPlayed: sessions._sum.plays ?? 0, turnedAway: sessions._sum.refused ?? 0, gaveUpWaiting: sessions._sum.leftWaiting ?? 0,
        dailyPattern: ready(PATTERN_DAYS.daily), weeklyPattern: ready(PATTERN_DAYS.weekly),
        note: windows[2] < 30 ? `Only ${windows[2]} player${windows[2] === 1 ? "" : "s"} in this period. The numbers are exact, but too few to plan by.` : since < PATTERN_DAYS.daily ? `Only ${since} day(s) of history. Peaks are exact; peak hours are a first impression.` : 'Enough for daily peaks' + (since < PATTERN_DAYS.weekly ? '; not yet for a weekly pattern.' : ' and a weekly pattern.'),
      },
      now: { people: live.reduce((n, r) => n + r.waiting + r.called + r.starting + r.playing, 0), regions: live },
      peak: { online: peak('online'), playing: peak('playing'), waiting: peak('waiting'), machines: peak('machines') },
      peakHours: byHour.filter((h) => h.highest > 0).slice(0, 6).map((h) => ({ from: clock(h.hour), to: clock(h.hour + 1), averagePeak: h.averagePeak, highest: h.highest, measuredHours: h.hours })),
      busiestWeekdays: byWeekday,
      busiestDays: daysTop.map((d) => ({ day: india(d.start).split(',').slice(0, 1)[0], peakOnline: d.peakOnline, at: d.peakOnlineAt && india(d.peakOnlineAt), users: d.users, players: d.players, hoursPlayed: Math.round(d.playedSeconds / 360) / 10 })),
      uniquePeople: Object.fromEntries(uniques.map(({ unit, ...u }) => [{ hour: 'thisHour', day: 'today', week: 'thisWeek', month: 'thisMonth' }[unit], { ...u, returningPlayers: u.players - u.newPlayers }])),
      trend: { last7Days: { players: windows[0], hoursPlayed: hours(week), peakOnline: most(week) }, sevenBefore: { players: windows[1], hoursPlayed: hours(before), peakOnline: most(before) }, changePercent: before.length < 7 ? null : { players: change(windows[0], windows[1]), hoursPlayed: change(hours(week), hours(before)), peakOnline: change(most(week), most(before)) } },
      splits: splits.length ? splits : `Shown from ${ENOUGH_PLAYERS} players on`,
      machines: { question: `Machines for the people who came in the last ${days} days: with none of them waiting, and with ${share}% waiting at most ${waitMinutes} min`, regions },
    };
  }

  /** Different players in each of these stretches of time. */
  private async playersIn(ranges: [Date, Date][]) {
    return Promise.all(
      ranges.map(async ([a, b]) => {
        const [r] = await this.prisma.$queryRaw<{ n: number }[]>`
          SELECT count(DISTINCT s."userId")::int AS n FROM "PlaySession" s JOIN "User" u ON u."id" = s."userId"
          WHERE s."runningAt" < ${b} AND (s."playedUntil" > ${a} OR s."playedUntil" IS NULL) AND s."runningAt" IS NOT NULL AND (${this.includeTest} OR NOT u."isTest")`;
        return r.n;
      }),
    );
  }

  private async machinesNeeded(from: Date, now: Date, live: { region: string; machines: number }[], q: { waitMinutes: number; share: number }) {
    const people = this.includeTest ? Prisma.empty : Prisma.sql`AND NOT u."isTest"`;
    const rows = await this.prisma.$queryRaw<{ region: string; person: string; at: Date; hold: number | null }[]>`
      SELECT e."regionId" AS region, e."userId" AS person, e."createdAt" AS at,
        CASE WHEN s."id" IS NOT NULL THEN extract(epoch FROM COALESCE(s."endedAt", ${now}) - s."startedAt") WHEN e."endReason" = 'not_started' THEN extract(epoch FROM e."endedAt" - e."readyAt") END::float8 AS hold
      FROM "QueueEntry" e JOIN "User" u ON u."id" = e."userId" LEFT JOIN "PlaySession" s ON s."queueEntryId" = e."id"
      WHERE e."createdAt" >= ${from} AND e."endReason" IS DISTINCT FROM 'switched' ${people}
      UNION ALL
      SELECT e."regionId", e."userId", e."at", NULL FROM "PlayEvent" e JOIN "User" u ON u."id" = e."userId" WHERE e."type" = 'queue.refused' AND e."at" >= ${from} AND e."regionId" IS NOT NULL ${people}
      ORDER BY at`;
    const kept = rows.flatMap((r) => (r.hold !== null ? [r.hold] : [])).sort((a, b) => a - b);
    const typicalSeconds = kept.length >= 5 ? kept[kept.length >> 1] : 45 * 60;
    return [...new Set([...live.map((l) => l.region), ...rows.map((r) => r.region)])].flatMap((region) => {
      const arrivals: Arrival[] = rows.filter((r) => r.region === region).map((r) => ({ at: +r.at, hold: r.hold, person: r.person }));
      const there = live.find((l) => l.region === region)?.machines ?? 0;
      const need = capacity(arrivals, { typicalSeconds, turnaroundSeconds: this.turnaround, machinesNow: there, ...q });
      return need ? [{ region, machinesNow: there, arrivals: arrivals.length, neededForNoWait: need.forNoWait, neededForThisWait: need.forWait, missing: Math.max(0, need.forWait - there), withMachinesNow: need.withMachinesNow }] : [];
    });
  }
}

const india = (d: Date) => d.toLocaleString('en-IN', { timeZone: ZONE, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/^(\w+), /, '$1 ');
const clock = (h: number) => `${((h + 11) % 12) + 1} ${h % 24 < 12 ? 'am' : 'pm'}`;
