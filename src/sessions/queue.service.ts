import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Game, PlanId, Prisma } from '@prisma/client';
import { Observable } from 'rxjs';
import { current, onePlayerPerGame, PLANS, takesTurnsPerGame, tier, TRIAL, TURN_PLANS } from '../common/plans';
import { GamesService } from '../games/games.service';
import { RigsService } from '../infra/rigs.service';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import { ms, pgCode, retrying, type Tx } from '../prisma/sql';
import { RedisService } from '../redis/redis.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { StoresService } from '../stores/stores.service';
import { TrialService } from '../subscriptions/trial.service';
import { refuseBlocked } from '../users/blocked';
import { UsersService } from '../users/users.service';
import { ActivityLog } from '../activity/activity-log.service';
import { assign, estimateWaits, KEEPS_PLACE, playTimes, sessionLeft, toMinutes, Turns, TYPICAL_SESSION_MS, UNPAID_MS, UNPAID_WINDOW_MS, type CardLoad, type FreeRig, type RigLoad, type Waiting } from './play.rules';
import { UsageService, type Usage } from './usage.service';

const OPEN = ['waiting', 'ready'] as const;
const isOpen = (status: string) => (OPEN as readonly string[]).includes(status);
const LIVE = ['starting', 'running'] as const;

/** A waiting page is told about changes this often. */
const REFRESH_MS = 2_000;
/** A page that was closed counts as present a moment longer, so a refresh doesn't lose a turn. */
const REFRESH_GRACE_MS = 15_000;
const BOARD_MS = 1_000;
/** Database lock for "who may play which game": games are shared by all regions, a region's own lock isn't enough. */
const GAME_LOCK = 7_240_311;

const onPage = {
  game: { select: { slug: true, title: true, backdrop: true } },
  region: { select: { id: true, name: true, country: true, flag: true, online: true } },
  session: { select: { id: true, status: true } },
} as const satisfies Prisma.QueueEntryInclude;
type EntryOnPage = Prisma.QueueEntryGetPayload<{ include: typeof onPage }>;
/** game_busy = someone else is playing this game; no_machine = every machine is taken */
type WaitReason = 'game_busy' | 'no_machine';
type Place = { position: number; etaMinutes: number | null; waitReason: WaitReason };
type Line = { kind: 'main' | 'trial'; plan: PlanId; priority: number; trialPassId: string | null };
type Closed = { id: string; userId: string; regionId: string; kind: string; trialPassId: string | null; gameSlug: string; waited: number; hadTurn: boolean; rig: string | null };

/**
 * The line for a machine. Postgres is the only truth: every change is one transaction, guarded by the rules in the
 * database (one place per player, one player per machine), so any number of API processes can run this side by side.
 */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly log = new Logger(QueueService.name);
  private readonly t = playTimes();
  private readonly onePerGame = onePlayerPerGame();
  /** how often "still here" is written down: a few times within the time that counts as present */
  private readonly touchEvery = Math.min(10_000, this.t.present / 4);
  private readonly turns = new Turns();
  private readonly boards = new Map<string, { at: number; places: Promise<Map<string, Place>> }>();
  private readonly typical = new Map<string, { at: number; value: number }>();
  /** entry id → waiting pages open on this process */
  private readonly pages = new Map<string, Set<(view: QueueView) => void>>();
  private refreshTimer?: NodeJS.Timeout;
  private refreshing = false;
  private touchedAt = 0;
  private closing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly games: GamesService,
    private readonly subs: SubscriptionsService,
    private readonly users: UsersService,
    private readonly usage: UsageService,
    private readonly trial: TrialService,
    private readonly rigs: RigsService,
    private readonly events: ActivityLog,
    private readonly metrics: MetricsService,
    private readonly redis: RedisService,
    private readonly stores: StoresService,
  ) {}

  /** Regions with what is really there: machines, players on them, players waiting. */
  regions() {
    return this.redis.cached('nimbus:regions', 3, async () => {
      const rows = await this.prisma.$queryRaw<{ id: string; name: string; country: string; flag: string | null; online: boolean; pingUrl: string | null; capacity: number; rigs: number; free: number; running: number; waiting: number }[]>`
        SELECT r."id", r."name", r."country", r."flag", r."online", r."pingUrl", r."capacity",
          (SELECT count(*) FROM "Rig" g WHERE g."regionId" = r."id" AND g."status" <> 'offline')::int AS rigs,
          (SELECT count(*) FROM "Rig" g WHERE g."regionId" = r."id" AND g."status" = 'free')::int AS free,
          (SELECT count(*) FROM "PlaySession" s WHERE s."regionId" = r."id" AND s."status" IN ('starting', 'running'))::int AS running,
          (SELECT count(*) FROM "QueueEntry" q WHERE q."regionId" = r."id" AND q."status" = 'waiting')::int AS waiting
        FROM "Region" r WHERE r."online" ORDER BY r."name"`;
      return rows.map(({ rigs, ...r }) => {
        const capacity = Math.min(r.capacity, rigs);
        const load = capacity ? Math.min(1, r.running / capacity) : 0;
        return { ...r, capacity, load, status: !capacity ? 'unavailable' : r.waiting || !r.free ? 'full' : load > 0.75 ? 'busy' : 'available' };
      });
    });
  }

  /**
   * Join the line for a game, or find the place you already have: reloading the page, a second tab or a double click
   * never costs a place. `trial` uses a ₹99 pass instead of a plan (its own line).
   */
  async join(userId: string, slug: string, regionId: string, opts: { trial?: boolean; launcher?: string } = {}) {
    // Asked together, looked at in order: the first thing that's wrong is what the player hears. The database may be in
    // another region (~75 ms per question), so what counts is how often we wait for it, not how much we ask.
    const playing = started(this.refuseIfPlaying(this.prisma, userId));
    const [known, found, machines] = [started(this.games.known(slug)), started(this.prisma.region.findUnique({ where: { id: regionId } })), started(this.rigs.serving(regionId))];
    refuseBlocked(await this.users.ensure(userId));
    const hours = opts.trial ? null : started(this.usage.usage(userId));
    const tries = started(this.refuseEndlessTries(userId));
    await playing;
    await tries;
    const [game, region] = [await known, await found];
    if (!region?.online) throw new BadRequestException({ code: 'NO_REGION', message: 'This region is closed at the moment. Please pick another one.' });
    const asked = started(this.lineFor(userId, game, hours));
    await this.games.assertPlayable(game); // nobody waits in line for a game that can't be started
    const line = await asked;
    await this.stores.require(userId, game.slug, opts.launcher); // nor for one the player doesn't own
    if (!(await machines)(line.plan)) {
      // someone who wanted to play and couldn't is demand too. Trying again and again counts once in ten minutes
      await this.events.record([{ type: 'queue.refused', userId, regionId, gameSlug: game.slug, reason: 'no_machines', sourceId: `refused:${userId}:${regionId}:${Math.floor(Date.now() / 600_000)}`, data: { game: game.slug, title: game.title, plan: line.plan, line: line.kind } }]);
      throw new ServiceUnavailableException({ code: 'NO_MACHINES', message: `There are no machines for this game in ${region.name} right now. Please try another region, or again later.` });
    }

    let id: string;
    let left: string | null;
    try {
      ({ id, left } = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        // one join, start or leave at a time per player
        const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp()::timestamptz(3) AS now FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
        const { live, mine, queuedAt } = await this.standing(tx, userId, regionId, line.kind);
        if (live) throw alreadyPlaying(live);
        const outOfTime = mine?.status === 'ready' && mine.readyExpiresAt! <= now;
        if (mine && !outOfTime && mine.gameSlug === game.slug && mine.regionId === regionId && mine.kind === line.kind) {
          // a better plan bought while waiting counts from now on
          await tx.queueEntry.update({ where: { id: mine.id }, data: { lastSeenAt: now, plan: line.plan, priority: line.priority } });
          return { id: mine.id, left: null };
        }
        if (mine) await this.close(tx, Prisma.sql`"id" = ${mine.id}`, outOfTime ? 'expired' : 'cancelled', outOfTime ? 'not_started' : 'switched');
        // the statement doesn't see its own row, so the place is one after everyone in front
        const [entry] = await tx.$queryRaw<{ id: string; position: number }[]>`
          INSERT INTO "QueueEntry" AS e ("id", "userId", "gameSlug", "regionId", "plan", "priority", "kind", "trialPassId", "createdAt", "queuedAt", "lastSeenAt")
          VALUES (${randomUUID()}, ${userId}, ${game.slug}, ${regionId}, ${line.plan}::"PlanId", ${line.priority}, ${line.kind}, ${line.trialPassId}, ${now}, ${queuedAt ?? now}, ${now})
          RETURNING e."id", 1 + (SELECT count(*) FROM "QueueEntry" o WHERE o."regionId" = e."regionId" AND o."kind" = e."kind" AND o."status" = 'waiting'
            AND (o."priority" > e."priority" OR (o."priority" = e."priority" AND (o."queuedAt" < e."queuedAt" OR (o."queuedAt" = e."queuedAt" AND o."id" <= e."id")))))::int AS position`;
        await this.events.add(tx, [{ type: 'queue.joined', userId, regionId, queueEntryId: entry.id, trialPassId: line.trialPassId, gameSlug: game.slug, data: { game: game.slug, title: game.title, position: entry.position, line: line.kind, plan: line.plan, keptPlace: !!queuedAt } }]);
        return { id: entry.id, left: mine?.regionId ?? null };
      }),
    ));
    } catch (e) {
      if (pgCode(e) !== '23505') throw e;
      const mine = await this.prisma.queueEntry.findFirst({ where: { userId, status: { in: [...OPEN] } }, select: { id: true } });
      if (!mine) throw e;
      return this.status(userId, mine.id);
    }
    if (left && left !== regionId) this.promoteSoon(left);
    await this.promote(regionId);
    return this.status(userId, id);
  }

  /** A player can only be in one place: playing comes before waiting. */
  private async refuseIfPlaying(db: Tx, userId: string) {
    const live = await db.playSession.findFirst({ where: { userId, status: { in: [...LIVE] } }, select: { id: true, status: true, trialPassId: true, game: { select: { slug: true, title: true } } } });
    if (live) throw alreadyPlaying(live);
  }

  /** A machine isn't a waiting room: long unpaid sign-ins take a break. Not for our own failures, and not once a store said yes. */
  private async refuseEndlessTries(userId: string) {
    const [held] = await this.prisma.$queryRaw<{ again: number }[]>`
      SELECT ceil(extract(epoch FROM t."connectedAt" + ${ms(UNPAID_WINDOW_MS)} - clock_timestamp()) / 60)::int AS again FROM (
        SELECT s."connectedAt", sum(s."endedAt" - s."connectedAt") OVER (ORDER BY s."connectedAt" DESC, s."id") AS held FROM "PlaySession" s JOIN "GameLaunch" l ON l."sessionId" = s."id"
        WHERE s."userId" = ${userId} AND s."status" = 'ended' AND s."connectedAt" > clock_timestamp() - ${ms(UNPAID_WINDOW_MS)} AND s."runningAt" IS NULL AND l."verifiedAt" IS NULL
          AND s."endReason" IN ('user', 'game_not_started', 'not_owned', 'not_verified', 'disconnected', 'store_closed') AND (l."reason" IS NULL OR l."reason" IN ('no_sign_in', 'did_not_start', 'closed_at_once', 'not_owned', 'store_closed', 'signed_out'))
      ) t WHERE t.held >= ${ms(UNPAID_MS)} ORDER BY t."connectedAt" DESC LIMIT 1`;
    if (!held) return;
    const wait = Math.max(1, held.again);
    throw new HttpException({ code: 'TOO_MANY_TRIES', message: `A machine waited ${UNPAID_MS / 60_000} minutes at the sign-in for you in the last hour, and no game was started. You can try again in ${wait} ${wait === 1 ? 'minute' : 'minutes'}.` }, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** `hours`: the player's plan and what is left of its hours; null = with a trial pass. */
  private async lineFor(userId: string, game: Game, hours: Promise<Usage> | null): Promise<Line> {
    const needs = current(game.requiredPlan);
    if (!hours) {
      const pass = await this.trial.usablePass(userId);
      if (!pass) throw new ForbiddenException({ code: 'NO_TRIAL', message: `Buy a ${TRIAL.minutes}-minute trial pass to play` });
      if (tier(game.requiredPlan) > tier('trial')) throw new ForbiddenException({ code: 'TRIAL_GAME', message: `${game.title} isn't included in the trial — pick another game, or get the ${PLANS[needs].name} plan`, requiredPlan: needs });
      return { kind: 'trial', plan: 'trial', priority: PLANS.trial.queuePriority, trialPassId: pass.id };
    }
    const usage = await hours, plan = usage.plan;
    if (!plan) throw new ForbiddenException({ code: 'NO_PLAN', message: 'Subscribe to start playing', requiredPlan: needs });
    if (tier(plan) < tier(game.requiredPlan)) throw new ForbiddenException({ code: 'UPGRADE_REQUIRED', message: `${game.title} needs the ${PLANS[needs].name} plan`, requiredPlan: needs });
    this.usage.refuseWithoutHours(usage, plan);
    return { kind: 'main', plan, priority: PLANS[plan].queuePriority, trialPassId: null };
  }

  /**
   * Where the player stands, asked after taking their lock: the session they have, the place they have, and a place
   * that is still theirs because one of our machines failed them just now (twice an hour, or it could be used to stay in front).
   */
  private async standing(tx: Tx, userId: string, regionId: string, kind: string) {
    const [r] = await tx.$queryRaw<{ live: LiveSession | null; mine: { id: string; status: string; gameSlug: string; regionId: string; kind: string; readyExpiresAt: string | null } | null; kept: { queuedAt: string; recent: boolean }[] | null }[]>`
      SELECT
        (SELECT jsonb_build_object('id', s."id", 'status', s."status", 'trialPassId', s."trialPassId", 'game', jsonb_build_object('slug', g."slug", 'title', g."title"))
          FROM "PlaySession" s JOIN "Game" g ON g."slug" = s."gameSlug" WHERE s."userId" = ${userId} AND s."status" IN ('starting', 'running') LIMIT 1) AS live,
        (SELECT jsonb_build_object('id', q."id", 'status', q."status", 'gameSlug', q."gameSlug", 'regionId', q."regionId", 'kind', q."kind", 'readyExpiresAt', q."readyExpiresAt")
          FROM "QueueEntry" q WHERE q."userId" = ${userId} AND q."status" IN ('waiting', 'ready') LIMIT 1) AS mine,
        (SELECT jsonb_agg(k ORDER BY k."endedAt" DESC) FROM (
          SELECT e."queuedAt", s."endedAt", s."endedAt" > clock_timestamp() - ${ms(this.t.keepPlace)} AND NOT EXISTS (SELECT 1 FROM "PlaySession" n WHERE n."userId" = s."userId" AND n."startedAt" > s."startedAt") AS recent
          FROM "PlaySession" s JOIN "QueueEntry" e ON e."id" = s."queueEntryId"
          WHERE s."userId" = ${userId} AND s."regionId" = ${regionId} AND e."kind" = ${kind} AND s."endReason" = ANY(${[...KEEPS_PLACE]}::text[]) AND s."endedAt" > clock_timestamp() - interval '1 hour') k) AS kept`;
    const kept = r.kept ?? [];
    return { live: r.live, mine: r.mine && { ...r.mine, readyExpiresAt: r.mine.readyExpiresAt ? new Date(r.mine.readyExpiresAt) : null }, queuedAt: kept.length <= 2 && kept[0]?.recent ? new Date(kept[0].queuedAt) : null };
  }

  /** Take places out of the line (any that match), give back the machine that was kept for them, and note why. */
  private async close(tx: Tx, which: Prisma.Sql, status: 'cancelled' | 'expired', reason: 'left' | 'switched' | 'not_started' | 'away' | 'no_access') {
    const closed = await tx.$queryRaw<Closed[]>`
      WITH gone AS (SELECT "id" FROM "QueueEntry" WHERE ${which} AND "status" IN ('waiting', 'ready') ORDER BY "id" FOR UPDATE),
      closed AS (
        UPDATE "QueueEntry" e SET "status" = ${status}::"QueueStatus", "endReason" = ${reason}, "endedAt" = GREATEST(clock_timestamp(), e."createdAt"), "updatedAt" = clock_timestamp()
        FROM gone WHERE e."id" = gone."id" RETURNING e."id", e."userId", e."regionId", e."kind", e."trialPassId", e."gameSlug",
          extract(epoch FROM COALESCE(e."readyAt", e."endedAt") - e."createdAt")::float8 AS waited, e."readyAt" IS NOT NULL AS "hadTurn"),
      freed AS (
        UPDATE "Rig" r SET "status" = 'free', "queueEntryId" = NULL, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        FROM closed WHERE r."queueEntryId" = closed."id" RETURNING r."name", closed."id")
      SELECT closed.*, freed."name" AS rig FROM closed LEFT JOIN freed ON freed."id" = closed."id"`;
    await this.events.add(
      tx,
      closed.map((e) => ({ type: status === 'expired' ? ('queue.expired' as const) : ('queue.left' as const), userId: e.userId, regionId: e.regionId, queueEntryId: e.id, trialPassId: e.trialPassId, rigName: e.rig, gameSlug: e.gameSlug, reason, data: { line: e.kind, game: e.gameSlug, waitedSeconds: Math.round(e.waited), hadTurn: e.hadTurn } })),
    );
    return closed;
  }

  async leave(userId: string, id: string, reason: 'left' | 'no_access' = 'left') {
    const closed = await retrying(() => this.prisma.$transaction((tx) => this.close(tx, Prisma.sql`"id" = ${id} AND "userId" = ${userId}`, 'cancelled', reason)));
    if (closed.length) return this.changed(closed[0].regionId, true);
    // leaving twice is fine
    if (!(await this.prisma.queueEntry.count({ where: { id, userId } }))) throw new NotFoundException('Queue entry not found');
  }

  /* ---------- whose turn is it ---------- */

  /** Give free machines to the players in front. One run at a time per region, here and across all API processes. */
  promote(regionId: string): Promise<void> {
    return this.turns.run(regionId, async () => {
      for (let again = true; again; ) again = await retrying(() => this.prisma.$transaction((tx) => this.promoteOnce(tx, regionId)));
      this.changed(regionId);
    });
  }
  promoteSoon(regionId: string) {
    void this.promote(regionId).catch((e) => this.log.error(`queue ${regionId}: ${(e as Error).message}`));
  }

  private async promoteOnce(tx: Tx, regionId: string): Promise<boolean> {
    // released when the transaction ends, so it also works through a connection pooler
    // (late and gone are from before the lock was ours. Whoever they miss is seen a tick later; close() checks again.)
    const turnOver = Prisma.sql`"regionId" = ${regionId} AND "status" = 'ready' AND "readyExpiresAt" <= clock_timestamp()`;
    const away = Prisma.sql`"regionId" = ${regionId} AND "status" = 'waiting' AND "lastSeenAt" < clock_timestamp() - ${ms(this.t.drop)}`;
    const [region] = await tx.$queryRaw<{ capacity: number; late: boolean; gone: boolean }[]>`
      SELECT "capacity", EXISTS (SELECT 1 FROM "QueueEntry" WHERE ${turnOver}) AS late, EXISTS (SELECT 1 FROM "QueueEntry" WHERE ${away}) AS gone
      FROM "Region" WHERE "id" = ${regionId} FOR NO KEY UPDATE`;
    if (!region) return false;
    if (region.late) await this.close(tx, turnOver, 'expired', 'not_started');
    if (region.gone) await this.close(tx, away, 'expired', 'away');

    // two regions must not let someone into the same game at once. Always taken after the region's lock, and what others did is seen from here on
    if (this.onePerGame) await tx.$queryRaw`SELECT 1 AS ok FROM pg_advisory_xact_lock(${GAME_LOCK}::bigint)`;

    // the free machines (locked), what is in use, and the first few of every plan: there are only so many machines.
    // Of players who take turns in a game only the first counts, and none while it is being played: they don't hold up the others
    const [now] = await tx.$queryRaw<{ free: FreeRig[] | null; loads: CardLoad[] | null; busy: number; trials: number; waiting: Waiting[] | null }[]>`
      WITH free AS MATERIALIZED (SELECT "name", "tier", "statusAt", "node", "card" FROM "Rig" WHERE "regionId" = ${regionId} AND "status" = 'free' ORDER BY "statusAt", "name" FOR NO KEY UPDATE),
      used AS (
        SELECT e."kind" = 'trial' OR s."trialPassId" IS NOT NULL AS trial
        FROM "Rig" r LEFT JOIN "QueueEntry" e ON e."id" = r."queueEntryId" LEFT JOIN "PlaySession" s ON s."id" = r."sessionId"
        WHERE r."regionId" = ${regionId} AND r."status" IN ('held', 'in_use')),
      here AS (
        SELECT e."id", e."kind", e."plan", e."gameSlug", e."priority", e."queuedAt", row_number() OVER (PARTITION BY e."kind", e."plan", e."gameSlug" ORDER BY e."priority" DESC, e."queuedAt", e."id") AS same
        FROM "QueueEntry" e WHERE e."regionId" = ${regionId} AND e."status" = 'waiting' AND e."lastSeenAt" >= clock_timestamp() - ${ms(this.t.present)} AND NOT ${this.gameBusy()}),
      line AS (
        SELECT *, row_number() OVER (PARTITION BY "kind", "plan" ORDER BY "priority" DESC, "queuedAt", "id") AS n
        FROM here WHERE same = 1 OR NOT ${this.takesTurns(Prisma.sql`here`)})
      SELECT (SELECT jsonb_agg(jsonb_build_object('name', "name", 'tier', "tier", 'node', "node", 'card', "card") ORDER BY "statusAt", "name") FROM free) AS free,
        (SELECT jsonb_agg(jsonb_build_object('node', c."node", 'card', c."card", 'players', c.n)) FROM (SELECT "node", "card", count(*)::int AS n FROM "Rig" WHERE "node" IS NOT NULL AND "status" IN ('held', 'in_use') GROUP BY 1, 2) c) AS loads,
        (SELECT count(*) FROM used)::int AS busy, (SELECT count(*) FROM used WHERE trial)::int AS trials,
        (SELECT jsonb_agg(jsonb_build_object('id', "id", 'kind', "kind", 'plan', "plan", 'game', "gameSlug") ORDER BY "priority" DESC, "queuedAt", "id") FROM line WHERE n <= (SELECT count(*) FROM free)) AS waiting`;
    if (!now.free || !now.waiting) return false;
    const turns = assign(now.waiting, now.free, { seats: region.capacity - now.busy, trials: TRIAL.maxConcurrent - now.trials, onePerGame: this.onePerGame }, now.loads ?? []);
    if (!turns.length) return false;

    const called = await tx.$queryRaw<{ id: string; userId: string; kind: string; trialPassId: string | null; gameSlug: string; rig: string; readyExpiresAt: Date; waited: number }[]>`
      WITH turn AS (SELECT t.*, clock_timestamp()::timestamptz(3) AS now FROM jsonb_to_recordset(${JSON.stringify(turns)}::jsonb) AS t("id" text, "rig" text)),
      called AS (
        UPDATE "QueueEntry" e SET "status" = 'ready', "readyAt" = GREATEST(turn.now, e."createdAt"), "readyExpiresAt" = GREATEST(turn.now, e."createdAt") + ${ms(this.t.hold)}, "updatedAt" = turn.now
        FROM turn WHERE e."id" = turn."id" AND e."status" = 'waiting' RETURNING e.*, turn."rig")
      UPDATE "Rig" r SET "status" = 'held', "queueEntryId" = called."id", "statusAt" = called."readyAt", "updatedAt" = called."readyAt"
      FROM called WHERE r."name" = called."rig"
      RETURNING called."id", called."userId", called."kind", called."trialPassId", called."gameSlug", called."rig", called."readyExpiresAt", extract(epoch FROM called."readyAt" - called."createdAt")::float8 AS waited`;
    const order = new Map(turns.map((x, i) => [x.id, i]));
    called.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    await this.events.add(
      tx,
      called.map((e) => ({ type: 'queue.ready' as const, userId: e.userId, regionId, queueEntryId: e.id, trialPassId: e.trialPassId, rigName: e.rig, gameSlug: e.gameSlug, data: { line: e.kind, game: e.gameSlug, waitedSeconds: Math.round(e.waited), until: e.readyExpiresAt.toISOString() } })),
    );
    for (const e of called) this.metrics.queueWait.observe({ line: e.kind }, e.waited);
    // someone left at that very moment: their machine is for the next in line
    return called.length < turns.length;
  }

  /** Does this place in line (table `e`) belong to a player who takes turns per game? */
  private takesTurns(e: Prisma.Sql) {
    return this.onePerGame ? Prisma.sql`(${e}."plan"::text = ANY(${TURN_PLANS}::text[]))` : Prisma.sql`false`;
  }

  /** The same, and their game is being played (or about to be), in any region and by anyone. */
  private gameBusy() {
    return Prisma.sql`(${this.takesTurns(Prisma.sql`e`)} AND (
      EXISTS (SELECT 1 FROM "PlaySession" p WHERE p."gameSlug" = e."gameSlug" AND p."status" IN ('starting', 'running'))
      OR EXISTS (SELECT 1 FROM "QueueEntry" o WHERE o."gameSlug" = e."gameSlug" AND o."status" = 'ready')))`;
  }

  /** Regions where time has passed something by: a turn not taken, a player gone, a free machine and someone for it. */
  async promoteDue() {
    const due = await this.prisma.$queryRaw<{ regionId: string }[]>`
      SELECT DISTINCT e."regionId" FROM "QueueEntry" e
      WHERE (e."status" = 'ready' AND e."readyExpiresAt" <= clock_timestamp())
        OR (e."status" = 'waiting' AND e."lastSeenAt" < clock_timestamp() - ${ms(this.t.drop)})
        OR (e."status" = 'waiting' AND e."lastSeenAt" >= clock_timestamp() - ${ms(this.t.present)} AND EXISTS (SELECT 1 FROM "Rig" r WHERE r."regionId" = e."regionId" AND r."status" = 'free') AND NOT ${this.gameBusy()})`;
    await Promise.all(due.map((r) => this.promote(r.regionId)));
  }

  /* ---------- what the waiting page shows ---------- */

  async status(userId: string, id: string): Promise<QueueView> {
    const e = await this.prisma.queueEntry.findUnique({ where: { id }, include: onPage });
    if (!e || e.userId !== userId) throw new NotFoundException('Queue entry not found');
    if (isOpen(e.status) && Date.now() - e.lastSeenAt.getTime() > this.touchEvery) await this.touch([id]);
    return this.view(e);
  }

  /** The page is open: keep the place. Rows that are being changed right now are left alone, they'll be seen next time. */
  private touch(ids: string[]) {
    return this.prisma.$executeRaw`
      UPDATE "QueueEntry" SET "lastSeenAt" = clock_timestamp()
      WHERE "id" IN (SELECT "id" FROM "QueueEntry" WHERE "id" = ANY(${ids}::text[]) AND "status" IN ('waiting', 'ready') FOR NO KEY UPDATE SKIP LOCKED)`;
  }

  private async view(e: EntryOnPage) {
    let place = e.status === 'waiting' ? (await this.places(e.regionId)).get(e.id) : undefined;
    if (e.status === 'waiting' && !place) place = (await this.places(e.regionId, true)).get(e.id); // joined a moment ago
    const { session, ...entry } = e;
    return { ...entry, position: place?.position ?? 0, etaMinutes: place ? place.etaMinutes : e.status === 'waiting' ? null : 0, waitReason: place?.waitReason ?? null, instant: this.onePerGame && !takesTurnsPerGame(e.plan), sessionId: session?.id ?? null, serverTime: new Date().toISOString() };
  }

  /** Everyone's position and expected wait in a region, worked out once a second at most, however many are waiting. */
  private places(regionId: string, fresh = false) {
    const have = this.boards.get(regionId);
    if (have && !fresh && Date.now() - have.at < BOARD_MS) return have.places;
    const places = this.loadPlaces(regionId);
    this.boards.set(regionId, { at: Date.now(), places });
    places.catch(() => this.boards.delete(regionId));
    return places;
  }

  private async loadPlaces(regionId: string) {
    const [line, rigs, region, typical, played] = await Promise.all([
      this.prisma.$queryRaw<Waiting[]>`SELECT "id", "kind", "plan", "gameSlug" AS game FROM "QueueEntry" WHERE "regionId" = ${regionId} AND "status" = 'waiting' ORDER BY "priority" DESC, "queuedAt", "id"`,
      this.prisma.rig.findMany({ where: { regionId, status: { not: 'offline' } }, include: { session: { select: { trialPassId: true, startedAt: true, runningAt: true, endsAt: true } } } }),
      this.prisma.region.findUnique({ where: { id: regionId }, select: { capacity: true } }),
      this.typicalSession(regionId),
      this.onePerGame ? this.gamesPlayed() : [],
    ]);
    const loads = rigs.map((r) => ({ tier: r.tier, status: r.status, statusAt: r.statusAt, session: r.session && { ...r.session, trial: !!r.session.trialPassId } }) as RigLoad);
    const now = Date.now(), trialMs = TRIAL.minutes * 60_000;
    const games = new Map<string, number>();
    for (const p of played) games.set(p.game, Math.max(games.get(p.game) ?? 0, sessionLeft(p.session, now, p.session || !p.trial ? typical : trialMs, trialMs)));
    const waits = estimateWaits(line, loads, { now, typical, trialMs, games: this.onePerGame ? games : undefined, maxTrials: TRIAL.maxConcurrent, seats: region?.capacity ?? 0 });
    const ahead: Record<string, number> = {};
    const places = new Map<string, Place>();
    // paying players first, as in assign(): a trial player waiting for a game has them in front as well
    for (const e of [...line.filter((x) => x.kind === 'main'), ...line.filter((x) => x.kind !== 'main')]) {
      const inLine = (ahead[e.kind] = (ahead[e.kind] ?? 0) + 1);
      const turns = this.onePerGame && takesTurnsPerGame(e.plan);
      const forGame = turns ? (ahead[`game ${e.game}`] = (ahead[`game ${e.game}`] ?? 0) + 1) : 0;
      const busy = turns && games.has(e.game);
      places.set(e.id, { position: busy ? forGame : inLine, etaMinutes: toMinutes(waits.get(e.id) ?? null), waitReason: busy ? 'game_busy' : 'no_machine' });
    }
    return places;
  }

  /** Every game someone is in, or has a machine ready for, whatever the region. */
  private async gamesPlayed(): Promise<{ game: string; trial: boolean; session: RigLoad['session'] }[]> {
    const [sessions, ready] = await Promise.all([
      this.prisma.playSession.findMany({ where: { status: { in: [...LIVE] } }, select: { gameSlug: true, trialPassId: true, startedAt: true, runningAt: true, endsAt: true } }),
      this.prisma.queueEntry.findMany({ where: { status: 'ready' }, select: { gameSlug: true, kind: true } }),
    ]);
    return [...sessions.map((s) => ({ game: s.gameSlug, trial: !!s.trialPassId, session: { ...s, trial: !!s.trialPassId } })), ...ready.map((e) => ({ game: e.gameSlug, trial: e.kind === 'trial', session: null }))];
  }

  /** How long people play here: the last 100 sessions of the past month. */
  private async typicalSession(regionId: string) {
    const have = this.typical.get(regionId);
    if (have && Date.now() - have.at < 60_000) return have.value;
    const [r] = await this.prisma.$queryRaw<{ n: number; avg: number | null }[]>`
      SELECT count(*)::int AS n, (avg(extract(epoch FROM "playedUntil" - "runningAt")) * 1000)::float8 AS avg FROM (
        SELECT "playedUntil", "runningAt" FROM "PlaySession"
        WHERE "regionId" = ${regionId} AND "endedAt" > now() - interval '30 days' AND "playedUntil" IS NOT NULL AND "trialPassId" IS NULL
        ORDER BY "endedAt" DESC LIMIT 100) s`;
    const value = r.n >= 5 ? Math.max(5 * 60_000, r.avg!) : TYPICAL_SESSION_MS;
    this.typical.set(regionId, { at: Date.now(), value });
    return value;
  }

  /**
   * The same as `status`, pushed whenever it changes (server-sent events). One database round per process serves every
   * open page, and a hidden tab hears about its turn at once, where its own timers would be up to a minute late.
   */
  watch(userId: string, id: string, first: QueueView): Observable<{ data: QueueView }> {
    return new Observable((out) => {
      let sent = '';
      let at = 0;
      let open = true;
      const show = (view: QueueView) => {
        const text = JSON.stringify({ ...view, serverTime: 0, lastSeenAt: 0, updatedAt: 0 });
        if (!open || (text === sent && Date.now() - at < 15_000)) return;
        sent = text;
        at = Date.now();
        out.next({ data: view });
        if (!isOpen(view.status)) out.complete();
      };
      show(first);
      if (!isOpen(first.status)) return;
      const mine = this.pages.get(id) ?? new Set();
      this.pages.set(id, mine.add(show));
      this.refreshTimer ??= setInterval(() => void this.refresh(), REFRESH_MS);
      void this.touch([id]).catch(() => {});
      return () => {
        open = false;
        mine.delete(show);
        if (mine.size) return;
        this.pages.delete(id);
        if (!this.closing) void this.steppedAway(userId, id).catch(() => {});
      };
    });
  }

  /** The last page for this place was closed. If it was a reload, the new page is back within seconds. */
  private steppedAway(userId: string, id: string) {
    return this.prisma.$executeRaw`
      UPDATE "QueueEntry" SET "lastSeenAt" = LEAST("lastSeenAt", clock_timestamp() - ${ms(Math.max(0, this.t.present - REFRESH_GRACE_MS))})
      WHERE "id" = ${id} AND "userId" = ${userId} AND "status" IN ('waiting', 'ready')`;
  }

  private async refresh() {
    if (this.refreshing) return;
    if (!this.pages.size) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
      return;
    }
    this.refreshing = true;
    try {
      const ids = [...this.pages.keys()];
      if (Date.now() - this.touchedAt > this.touchEvery) {
        this.touchedAt = Date.now();
        await this.touch(ids);
      }
      for (const e of await this.prisma.queueEntry.findMany({ where: { id: { in: ids } }, include: onPage })) {
        const view = await this.view(e);
        this.pages.get(e.id)?.forEach((show) => show(view));
      }
    } catch (e) {
      this.log.warn(`waiting pages: ${(e as Error).message}`);
    } finally {
      this.refreshing = false;
    }
  }

  /** Something changed in this region: forget what was worked out, tell the open pages, hand the events on. */
  changed(regionId: string, machineMayBeFree = false) {
    this.boards.delete(regionId);
    if (this.pages.size) setTimeout(() => void this.refresh(), 20);
    this.events.kick();
    if (machineMayBeFree) this.promoteSoon(regionId);
  }

  /** Numbers for Grafana. */
  async measure() {
    const [line, rigs] = await Promise.all([this.prisma.queueEntry.groupBy({ by: ['regionId', 'kind'], where: { status: 'waiting' }, _count: true }), this.prisma.rig.groupBy({ by: ['regionId', 'status'], _count: true })]);
    this.metrics.queuePlayers.reset();
    this.metrics.rigs.reset();
    for (const l of line) this.metrics.queuePlayers.set({ region: l.regionId, line: l.kind }, l._count);
    for (const r of rigs) this.metrics.rigs.set({ region: r.regionId, status: r.status }, r._count);
  }

  onModuleDestroy() {
    this.closing = true;
    clearInterval(this.refreshTimer);
  }
}

export type QueueView = Omit<EntryOnPage, 'session'> & {
  /** place in line, 1 = next; 0 when not waiting */
  position: number;
  /** null = nobody can say (no machine is running) */
  etaMinutes: number | null;
  /** why they wait; null when not waiting. With game_busy, `position` counts the players waiting for this same game */
  waitReason: WaitReason | null;
  /** this plan never waits for a game: the page starts it by itself */
  instant: boolean;
  sessionId: string | null;
  serverTime: string;
};

/** Started now, looked at later: failing before that isn't an unhandled rejection. */
function started<T>(work: Promise<T>) {
  work.catch(() => {});
  return work;
}

type LiveSession = { id: string; status: string; trialPassId: string | null; game: { slug: string; title: string } };
export const alreadyPlaying = (s: LiveSession) =>
  new ConflictException({ code: 'ALREADY_PLAYING', message: `${s.game.title} is still running. Go back to it, or end it first.`, session: { id: s.id, status: s.status, trial: !!s.trialPassId, game: s.game } });
