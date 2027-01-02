import { ConflictException, ForbiddenException, GoneException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PlanId, PlaySession } from '@prisma/client';
import { activePlan, choosesPicture, PLANS, startFps, startResolution } from '../common/plans';
import { publicGame } from '../games/games.service';
import { LaunchService } from '../infra/launch.service';
import { RigsService } from '../infra/rigs.service';
import { StreamTokenService } from '../infra/stream-token.service';
import { relayFor } from '../infra/turn';
import { MetricsService } from '../metrics/metrics.service';
import { PrismaService } from '../prisma/prisma.service';
import { ms, pgCode, retrying, type Tx } from '../prisma/sql';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { StoresService } from '../stores/stores.service';
import { refuseBlocked } from '../users/blocked';
import { TrialService } from '../subscriptions/trial.service';
import { ActivityLog, type NewActivity } from '../activity/activity-log.service';
import { AWAY_MS, failMessage, MAX_BOOTS, playTimes, type EndReason } from './play.rules';
import { streamSample, type StreamNumbers } from './stream-sample';
import { alreadyPlaying, QueueService } from './queue.service';
import { usedInMonth, UsageService } from './usage.service';

const LIVE = ['starting', 'running'] as const;
const isLive = (s: { status: string }) => (LIVE as readonly string[]).includes(s.status);

type StartOptions = { launcher?: string; resolution?: string; fps?: number; device?: { name: string; kind: string; userAgent?: string } };

/**
 * A play session, from "start playing" to the end:
 *
 *   starting  the machine is being switched on (KubeVirt only)
 *   running   the machine is up. `connectedAt` is the first picture. `runningAt` is when the store has started the game: hours
 *             and trial minutes count from there. A session without a game of its own to open counts from the picture
 *   ended     it was played, or the player left before it began
 *   failed    our side didn't work: nothing is counted, a trial pass is given back, the place in line is kept
 *
 * Nothing lives in this process's memory. Every step is a conditional update in one transaction, so any API process
 * can take the next one, two at once do no harm, and a crash leaves nothing half done.
 */
@Injectable()
export class SessionsService {
  private readonly log = new Logger(SessionsService.name);
  private readonly t = playTimes();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly rigs: RigsService,
    private readonly tokens: StreamTokenService,
    private readonly subs: SubscriptionsService,
    private readonly usage: UsageService,
    private readonly trial: TrialService,
    private readonly events: ActivityLog,
    private readonly metrics: MetricsService,
    private readonly launches: LaunchService,
    private readonly stores: StoresService,
  ) {}

  /** Your turn: take the machine that was kept for you. Pressing it twice gives the same session. */
  async start(userId: string, queueId: string, opts: StartOptions) {
    const entry = await this.prisma.queueEntry.findUnique({ where: { id: queueId }, include: { session: { select: { id: true, status: true } } } });
    if (!entry || entry.userId !== userId) throw new NotFoundException('Queue entry not found');
    if (entry.session && isLive(entry.session)) return this.get(userId, entry.session.id);
    if (entry.kind === 'main') await this.stillAllowed(userId, entry.plan, queueId); // a plan or the month's hours can run out while waiting
    // no machine for a game the player doesn't own, and it opens with the store that said so
    const owned = await this.stores.require(userId, entry.gameSlug, opts.launcher);
    opts = { ...opts, launcher: owned.launcher?.id ?? opts.launcher };

    const device = opts.device
      ? await this.prisma.device.upsert({
          where: { userId_name: { userId, name: opts.device.name } },
          create: { userId, ...opts.device },
          update: { lastSeenAt: new Date(), userAgent: opts.device.userAgent },
        })
      : null;
    try {
      const id = await retrying(() => this.prisma.$transaction((tx) => this.takeTurn(tx, userId, queueId, opts, device?.id)));
      this.usage.notify(userId);
      this.queue.changed(entry.regionId);
      return this.get(userId, id);
    } catch (e) {
      if (e instanceof PassGone) {
        await this.queue.leave(userId, queueId, 'no_access');
        throw new ForbiddenException({ code: 'TRIAL_USED', message: 'This trial pass has already been used' });
      }
      if (pgCode(e) === '23505' && /one_live_per_machine/.test((e as Error).message ?? '')) await this.noteConflict(queueId);
      // two at once: the other one won, and it is the same session
      if (pgCode(e) !== '23505' && !(e instanceof TurnGone)) throw e;
      return this.whyNot(userId, queueId);
    }
  }

  /** Everything or nothing: the turn is used, the machine is theirs, the trial pass is claimed and the session exists. */
  private async takeTurn(tx: Tx, userId: string, queueId: string, opts: StartOptions, deviceId?: string) {
    const [player] = await tx.$queryRaw<{ blockedAt: Date | null }[]>`SELECT "blockedAt" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
    if (player) refuseBlocked(player);
    const [turn] = await tx.$queryRaw<{ gameSlug: string; regionId: string; plan: PlanId; kind: string; trialPassId: string | null; createdAt: Date; now: Date; name: string; publicIp: string | null; streamUrl: string | null; node: string | null; card: string | null }[]>`
      WITH turn AS (
        UPDATE "QueueEntry" SET "status" = 'started', "endReason" = 'started', "endedAt" = GREATEST(clock_timestamp(), "createdAt"), "updatedAt" = clock_timestamp()
        WHERE "id" = ${queueId} AND "userId" = ${userId} AND "status" = 'ready' AND "readyExpiresAt" > clock_timestamp()
        RETURNING "id", "gameSlug", "regionId", "plan", "kind", "trialPassId", "createdAt", "endedAt" AS now)
      SELECT turn.*, r."name", r."publicIp", r."streamUrl", r."node", r."card" FROM turn JOIN "Rig" r ON r."queueEntryId" = turn."id" FOR NO KEY UPDATE OF r`;
    if (!turn) throw new TurnGone();
    const { now, plan, trialPassId } = turn;
    const rig = { name: turn.name, regionId: turn.regionId, publicIp: turn.publicIp, streamUrl: turn.streamUrl };
    const up = !this.rigs.boots;
    const install = await this.launches.pick(tx, turn.gameSlug, rig.name, opts.launcher);

    const s = await tx.playSession.create({
      data: {
        userId,
        queueEntryId: queueId,
        gameSlug: turn.gameSlug,
        regionId: turn.regionId,
        plan,
        launcher: install?.launcher ?? opts.launcher,
        ...(install && { launch: { create: { installId: install.id, rigName: rig.name } } }),
        resolution: startResolution(opts.resolution, plan),
        fps: startFps(opts.fps, plan),
        status: up ? 'running' : 'starting',
        startedAt: now,
        bootAt: now,
        rigReadyAt: up ? now : null,
        vmName: rig.name,
        ...(up && this.rigs.address(rig)),
        ...(turn.node && { vmNode: turn.node, vmCard: turn.card }),
        deviceId,
        trialPassId,
      },
    });
    await tx.rig.update({ where: { name: rig.name }, data: { status: 'in_use', queueEntryId: null, sessionId: s.id, statusAt: now } });
    const about = { userId, regionId: turn.regionId, queueEntryId: queueId, sessionId: s.id, trialPassId, rigName: rig.name, gameSlug: s.gameSlug };
    const events: NewActivity[] = [
      { type: 'queue.started', ...about, data: { line: turn.kind } },
      { type: 'session.created', ...about, data: { game: s.gameSlug, plan, resolution: s.resolution, fps: s.fps, launcher: s.launcher, node: s.vmNode, card: s.vmCard } },
    ];
    if (trialPassId) {
      // bought in time and waiting since: a pass that runs out in line still counts
      if (!(await this.trial.claim(tx, trialPassId, s.id, turn.createdAt))) throw new PassGone();
      events.push({ type: 'trial.started', ...about });
    }
    if (up) events.push({ type: 'session.rig_ready', ...about, data: { seconds: 0 } });
    await this.events.add(tx, events);
    return s.id;
  }

  private async stillAllowed(userId: string, joinedWith: PlanId, queueId: string) {
    try {
      const [plan, hours] = await Promise.all([this.subs.plan(userId), this.usage.usage(userId, joinedWith)]);
      if (!plan) throw new ForbiddenException({ code: 'NO_PLAN', message: 'Your plan has ended. Renew it to keep playing.', requiredPlan: 'standard' });
      this.usage.refuseWithoutHours(hours, joinedWith);
    } catch (e) {
      // the machine is for someone who can play
      if (e instanceof ForbiddenException) await this.queue.leave(userId, queueId, 'no_access').catch(() => {});
      throw e;
    }
  }

  /** The machine kept for this player has someone else's session: our tables disagree, and the database refused it. */
  private async noteConflict(queueId: string) {
    const [rig] = await this.prisma.$queryRaw<{ name: string; regionId: string; sessionId: string }[]>`
      SELECT r."name", r."regionId", s."id" AS "sessionId" FROM "Rig" r JOIN "PlaySession" s ON s."vmName" = r."name" AND s."status" IN ('starting', 'running') WHERE r."queueEntryId" = ${queueId}`;
    if (!rig) return;
    this.log.error(`${rig.name} was kept for ${queueId} but has the session ${rig.sessionId}`);
    await this.events.recordAtMost(60, { type: 'rig.conflict', userId: null, regionId: rig.regionId, queueEntryId: queueId, sessionId: rig.sessionId, rigName: rig.name });
  }

  /** The turn couldn't be taken: say why, or hand over the session that already exists. */
  private async whyNot(userId: string, queueId: string) {
    const [e, live] = await Promise.all([
      this.prisma.queueEntry.findUniqueOrThrow({ where: { id: queueId } }),
      this.prisma.playSession.findFirst({ where: { userId, status: { in: [...LIVE] } }, select: { id: true, status: true, trialPassId: true, queueEntryId: true, game: { select: { slug: true, title: true } } } }),
    ]);
    if (live?.queueEntryId === queueId) return this.get(userId, live.id);
    if (live) throw alreadyPlaying(live);
    if (e.status === 'waiting') throw new ConflictException({ code: 'NOT_YOUR_TURN', message: "It isn't your turn yet." });
    if (e.status === 'started') throw new GoneException({ code: 'TURN_USED', message: 'This session is already over. Join again to play.' });
    throw new GoneException({ code: 'TURN_GONE', message: "You didn't start in time, so the machine went to the next player. Join again to play." });
  }

  /* ---------- the machine ---------- */

  /** One round for every machine that is starting. Called every few seconds by every API process. */
  async startMachines() {
    if (!this.rigs.boots) return;
    const starting = await this.prisma.$queryRaw<{ id: string; userId: string; regionId: string; vmName: string; late: boolean }[]>`
      SELECT "id", "userId", "regionId", "vmName", "bootAt" < clock_timestamp() - ${ms(this.t.boot)} AS late FROM "PlaySession" WHERE "status" = 'starting' AND "vmName" IS NOT NULL`;
    await Promise.all(
      starting.map(async (s) => {
        try {
          const up = await this.rigs.startStep(s.vmName, s.id, s.userId);
          if (up) await this.machineUp(s, up);
          else if (s.late) await this.machineFailed(s, `not up after ${this.t.boot / 1000} s`);
        } catch (e) {
          // a cluster that doesn't answer for a moment is no reason to give up; the time limit is
          const { message, status } = e as Error & { status?: number };
          if (s.late || status === 404 || (status === undefined && !/fetch failed|aborted|timeout/i.test(message))) await this.machineFailed(s, message).catch((x) => this.log.error(`${s.id}: ${(x as Error).message}`));
          else this.log.warn(`starting ${s.vmName}: ${message}`);
        }
      }),
    );
  }

  private async machineUp(s: { id: string; userId: string; regionId: string; vmName: string }, up: { ip: string; node?: string }) {
    const rig = await this.prisma.rig.findUniqueOrThrow({ where: { name: s.vmName } });
    const at = this.rigs.address(rig, up);
    const ready = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        const [r] = await tx.$queryRaw<{ seconds: number }[]>`
          UPDATE "PlaySession" SET "status" = 'running', "rigReadyAt" = GREATEST(clock_timestamp(), "startedAt"), "vmIp" = ${at.vmIp}, "vmNode" = ${at.vmNode}, "streamUrl" = ${at.streamUrl}, "updatedAt" = clock_timestamp()
          WHERE "id" = ${s.id} AND "status" = 'starting' AND "vmName" = ${s.vmName} RETURNING extract(epoch FROM clock_timestamp() - "bootAt")::float8 AS seconds`;
        if (!r) return null; // the player left meanwhile; the machine is being shut down already
        await this.rigs.started(tx, s.vmName);
        await this.events.add(tx, [{ type: 'session.rig_ready', userId: s.userId, regionId: s.regionId, sessionId: s.id, rigName: s.vmName, data: { seconds: Math.round(r.seconds) } }]);
        return r;
      }),
    );
    if (!ready) return;
    this.metrics.rigStart.observe(ready.seconds);
    this.usage.notify(s.userId);
    this.queue.changed(s.regionId);
  }

  /** It didn't start: give the player another free machine if there is one, else call the session off. */
  private async machineFailed(s: { id: string; userId: string; regionId: string; vmName: string }, why: string) {
    this.log.error(`${s.vmName} failed to start for ${s.id}: ${why}`);
    const next = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        // same lock as handing out turns: the machine must not be given to two people
        await tx.$queryRaw`SELECT 1 FROM "Region" WHERE "id" = ${s.regionId} FOR NO KEY UPDATE`;
        const [mine] = await tx.$queryRaw<{ plan: PlanId; bootAttempts: number }[]>`SELECT "plan", "bootAttempts" FROM "PlaySession" WHERE "id" = ${s.id} AND "status" = 'starting' AND "vmName" = ${s.vmName} FOR UPDATE`;
        if (!mine) return 'over';
        const rig = mine.bootAttempts < MAX_BOOTS ? await this.rigs.pickFree(tx, s.regionId, mine.plan) : null;
        if (!rig) return null;
        await this.rigs.release(tx, s.id, why);
        await tx.$executeRaw`UPDATE "PlaySession" SET "vmName" = ${rig}, "bootAt" = GREATEST(clock_timestamp(), "startedAt"), "bootAttempts" = "bootAttempts" + 1, "failReason" = ${why.slice(0, 500)}, "updatedAt" = clock_timestamp() WHERE "id" = ${s.id}`;
        await tx.$executeRaw`UPDATE "Rig" SET "status" = 'in_use', "sessionId" = ${s.id}, "statusAt" = clock_timestamp(), "updatedAt" = clock_timestamp() WHERE "name" = ${rig}`;
        await this.events.add(tx, [{ type: 'session.rig_changed', userId: s.userId, regionId: s.regionId, sessionId: s.id, rigName: rig, reason: 'boot_failed', data: { from: s.vmName } }]);
        return rig;
      }),
    );
    if (!next) await this.close(s.id, 'boot_failed', why);
    else if (next !== 'over') this.queue.changed(s.regionId);
  }

  /* ---------- while playing ---------- */

  /**
   * The player's page checks in every few seconds. `playing` = there is a picture: the first one opens the launcher,
   * later ones keep the session alive. The answer tells the page when it's over, and why. `stream` is what their
   * browser measured since the last time; it is noted, and nothing depends on it.
   */
  async seen(userId: string, id: string, playing: boolean, stream?: unknown) {
    if (playing) {
      const here = await this.prisma.$executeRaw`
        UPDATE "PlaySession" SET "lastSeenAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        WHERE "id" = ${id} AND "userId" = ${userId} AND "status" = 'running' AND "connectedAt" IS NOT NULL AND "awayNotedAt" IS NULL`;
      if (!here && !(await this.cameBack(userId, id))) await this.firstPicture(userId, id);
      const m = streamSample(stream);
      if (m) await this.measured(userId, id, m).catch((e) => this.log.warn(`stream numbers of ${id}: ${(e as Error).message}`));
    }
    const s = await this.prisma.playSession.findUnique({ where: { id }, select: { id: true, userId: true, status: true, endReason: true, runningAt: true, endsAt: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    return { id: s.id, status: s.status, endReason: s.endReason, runningAt: s.runningAt, endsAt: s.endsAt, serverTime: new Date().toISOString() };
  }

  private measured(userId: string, id: string, m: StreamNumbers) {
    return this.prisma.$executeRaw`
      INSERT INTO "StreamSample" ("sessionId", "at", "seconds", "fps", "targetFps", "width", "height", "bitrateKbps", "lossPercent", "pingMs", "jitterMs", "freezes", "codec")
      SELECT "id", clock_timestamp(), ${m.seconds}, ${m.fps}, ${m.targetFps}, ${m.width}, ${m.height}, ${m.bitrateKbps}, ${m.lossPercent}, ${m.pingMs}, ${m.jitterMs}, ${m.freezes}, ${m.codec}
      FROM "PlaySession" WHERE "id" = ${id} AND "userId" = ${userId} AND "status" = 'running' AND "connectedAt" IS NOT NULL ON CONFLICT DO NOTHING`;
  }

  /** Pages that went silent: written down when it happens. The machine is still theirs until the grace time is over. */
  async noteAway() {
    await this.prisma.$transaction(async (tx) => {
      const away = await tx.$queryRaw<(Pick<PlaySession, 'id' | 'userId' | 'regionId' | 'trialPassId' | 'vmName' | 'gameSlug'> & { lastSeenAt: Date })[]>`
        UPDATE "PlaySession" SET "awayNotedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
        WHERE "status" = 'running' AND "connectedAt" IS NOT NULL AND "awayNotedAt" IS NULL AND "lastSeenAt" < clock_timestamp() - ${ms(AWAY_MS)}
        RETURNING "id", "userId", "regionId", "trialPassId", "vmName", "gameSlug", "lastSeenAt"`;
      await this.events.add(
        tx,
        away.map((s) => ({ type: 'session.disconnected' as const, userId: s.userId, regionId: s.regionId, sessionId: s.id, trialPassId: s.trialPassId, rigName: s.vmName, gameSlug: s.gameSlug, data: { lastSeenAt: s.lastSeenAt.toISOString() } })),
      );
    });
  }

  private cameBack(userId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const [s] = await tx.$queryRaw<{ away: number; regionId: string; gameSlug: string; vmName: string | null; trialPassId: string | null }[]>`
        UPDATE "PlaySession" s SET "lastSeenAt" = clock_timestamp(), "awayNotedAt" = NULL, "updatedAt" = clock_timestamp()
        FROM (SELECT "id", "lastSeenAt" FROM "PlaySession" WHERE "id" = ${id} AND "userId" = ${userId} AND "status" = 'running' AND "awayNotedAt" IS NOT NULL FOR NO KEY UPDATE) was
        WHERE s."id" = was."id" RETURNING extract(epoch FROM s."lastSeenAt" - was."lastSeenAt")::float8 AS away, s."regionId", s."gameSlug", s."vmName", s."trialPassId"`;
      if (s) await this.events.add(tx, [{ type: 'session.reconnected', userId, regionId: s.regionId, sessionId: id, trialPassId: s.trialPassId, rigName: s.vmName, gameSlug: s.gameSlug, data: { awaySeconds: Math.round(s.away) } }]);
      return !!s;
    });
  }

  private async firstPicture(userId: string, id: string) {
    const own = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        const [r] = await tx.$queryRaw<{ regionId: string; vmName: string | null; gameSlug: string; trialPassId: string | null; seconds: number; opens: boolean }[]>`
          UPDATE "PlaySession" s SET "connectedAt" = GREATEST(t.now, "startedAt"), "lastSeenAt" = GREATEST(t.now, "startedAt"), "updatedAt" = t.now
          FROM (SELECT clock_timestamp()::timestamptz(3) AS now) t WHERE "id" = ${id} AND "userId" = ${userId} AND "status" = 'running' AND "connectedAt" IS NULL
          RETURNING "regionId", "vmName", "gameSlug", "trialPassId", extract(epoch FROM "connectedAt" - "rigReadyAt")::float8 AS seconds, EXISTS (SELECT 1 FROM "GameLaunch" l WHERE l."sessionId" = s."id") AS opens`;
        if (r) await this.events.add(tx, [{ type: 'session.connected', userId, regionId: r.regionId, sessionId: id, trialPassId: r.trialPassId, rigName: r.vmName, gameSlug: r.gameSlug, data: { connectSeconds: Math.round(r.seconds * 10) / 10 } }]);
        return r;
      }),
    );
    if (own && !own.opens) await this.startClock(id); // nothing to wait for
  }

  /**
   * Paid time begins: the store's launcher has started the game, so the account may play it. Before that, signing in and
   * waiting cost nothing. Called every few seconds by every API process.
   */
  async startClocks() {
    const due = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "PlaySession" s JOIN "GameLaunch" l ON l."sessionId" = s."id"
      WHERE s."status" = 'running' AND s."connectedAt" IS NOT NULL AND s."runningAt" IS NULL AND l."state" = 'running' AND l."ownedAt" IS NOT NULL AND l."brokenAt" IS NULL`;
    for (const s of due) await this.startClock(s.id).catch((e) => this.log.error(`starting the clock of ${s.id}: ${(e as Error).message}`));
  }

  private async startClock(id: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id }, include: { trialPass: { select: { minutes: true } }, game: { select: { title: true } } } });
    if (!s || s.status !== 'running' || s.runningAt || !s.connectedAt) return;
    const seconds = s.trialPass ? s.trialPass.minutes * 60 : Math.min((await this.usage.usage(s.userId, s.plan)).remainingSeconds, this.t.longest / 1000);
    const started = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        const [r] = await tx.$queryRaw<{ endsAt: Date; connect: number; unpaid: number }[]>`
          UPDATE "PlaySession" SET "runningAt" = GREATEST(t.now, "connectedAt"), "endsAt" = GREATEST(t.now, "connectedAt") + ${ms(seconds * 1000)}, "updatedAt" = t.now
          FROM (SELECT clock_timestamp()::timestamptz(3) AS now) t WHERE "id" = ${id} AND "status" = 'running' AND "connectedAt" IS NOT NULL AND "runningAt" IS NULL
          RETURNING "endsAt", extract(epoch FROM "connectedAt" - "rigReadyAt")::float8 AS connect, extract(epoch FROM "runningAt" - "connectedAt")::float8 AS unpaid`;
        if (r) await this.events.add(tx, [{ type: 'session.playing', userId: s.userId, regionId: s.regionId, sessionId: id, trialPassId: s.trialPassId, rigName: s.vmName, gameSlug: s.gameSlug, data: { game: s.gameSlug, title: s.game.title, connectSeconds: Math.round(r.connect * 10) / 10, unpaidSeconds: Math.round(r.unpaid), until: r.endsAt.toISOString() } }]);
        return !!r;
      }),
    );
    if (!started) return;
    this.usage.notify(s.userId);
    this.queue.changed(s.regionId);
  }

  /**
   * Sessions whose time has come: trial or hours used up, too long, player gone, never a picture, or stuck starting. Also when
   * the game was closed, the store never started it, or the lock on the machine is broken or can't be checked any more.
   */
  async endDue() {
    const due = await this.prisma.$queryRaw<(Pick<PlaySession, 'id' | 'userId' | 'plan' | 'regionId' | 'trialPassId' | 'endsAt'> & { why: 'boot_failed' | 'never_connected' | 'seat_broken' | 'seat_silent' | 'game_closed' | 'store_closed' | 'not_owned' | 'not_verified' | 'disconnected' | 'time' | null; tooLong: boolean; broken: string | null })[]>`
      SELECT * FROM (SELECT s."id", s."userId", s."plan", s."regionId", s."trialPassId", s."endsAt", l."brokenWhy" AS broken,
        COALESCE(s."runningAt" <= now.t - ${ms(this.t.longest)}, false) AS "tooLong",
        CASE
          WHEN s."status" = 'starting' THEN CASE WHEN s."bootAt" <= now.t - ${ms(2 * this.t.boot)} THEN 'boot_failed' END
          WHEN s."connectedAt" IS NULL THEN CASE WHEN s."rigReadyAt" <= now.t - ${ms(this.t.connect)} THEN 'never_connected' END
          WHEN l."brokenAt" IS NOT NULL THEN 'seat_broken'
          WHEN l."state" = 'closed' THEN CASE WHEN l."reason" IN ('store_closed', 'signed_out') THEN 'store_closed' ELSE 'game_closed' END
          WHEN s."runningAt" IS NULL AND l."state" = 'failed' AND l."reason" = 'not_owned' THEN 'not_owned'
          WHEN s."endsAt" <= now.t THEN 'time'
          WHEN COALESCE(s."lastSeenAt", s."connectedAt") <= now.t - CASE WHEN s."runningAt" IS NULL AND l."sessionId" IS NOT NULL THEN ${ms(this.t.graceSignIn)} ELSE ${ms(this.t.grace)} END THEN 'disconnected'
          WHEN s."runningAt" IS NULL AND (s."connectedAt" <= now.t - ${ms(this.t.unpaid)} OR (l."state" = 'failed' AND l."reportedAt" <= now.t - ${ms(this.t.giveUp)})) THEN 'not_verified'
          WHEN s."runningAt" IS NOT NULL AND l."state" = 'running' AND l."reportedAt" <= now.t - ${ms(this.t.silent)} THEN 'seat_silent'
        END AS why
        FROM (SELECT clock_timestamp() AS t) now, "PlaySession" s LEFT JOIN "GameLaunch" l ON l."sessionId" = s."id"
        WHERE s."status" IN ('starting', 'running')) x WHERE x."why" IS NOT NULL`;
    for (const s of due) {
      try {
        if (s.why !== 'time') await this.close(s.id, s.why!, s.why === 'boot_failed' ? 'nobody finished starting it' : s.why === 'seat_broken' ? `the lock was broken: ${s.broken}` : undefined);
        else if (s.trialPassId) await this.close(s.id, 'trial_over');
        else if (s.tooLong) await this.close(s.id, 'max_length');
        else await this.outOfHours(s);
      } catch (e) {
        this.log.error(`ending ${s.id}: ${(e as Error).message}`);
      }
    }
  }

  /** Sessions whose machine went down under them. */
  async endLost() {
    for (const id of await this.rigs.lost()) await this.close(id, 'rig_lost', 'the machine went down');
  }

  /** The hours should be used up now. Check again: a new month may have begun, or the plan may have changed. */
  private async outOfHours(s: Pick<PlaySession, 'id' | 'userId' | 'plan' | 'regionId' | 'endsAt'>) {
    const { remainingSeconds } = await this.usage.usage(s.userId, s.plan);
    if (remainingSeconds <= 0) return this.close(s.id, 'quota');
    await this.prisma.$transaction(async (tx) => {
      const [r] = await tx.$queryRaw<{ endsAt: Date }[]>`
        UPDATE "PlaySession" SET "endsAt" = LEAST(clock_timestamp() + ${ms(remainingSeconds * 1000)}, "runningAt" + ${ms(this.t.longest)}), "updatedAt" = clock_timestamp()
        WHERE "id" = ${s.id} AND "status" = 'running' AND "endsAt" = ${s.endsAt} RETURNING "endsAt"`;
      if (r) await this.events.add(tx, [{ type: 'session.extended', userId: s.userId, regionId: s.regionId, sessionId: s.id, data: { until: r.endsAt.toISOString() } }]);
    });
  }

  /* ---------- the end ---------- */

  async end(userId: string, id: string, reason: 'user' | 'game_not_started' = 'user') {
    const s = await this.prisma.playSession.findUnique({ where: { id }, select: { userId: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    await this.close(id, reason);
    const ended = await this.prisma.playSession.findUniqueOrThrow({ where: { id } });
    return { ...withMessage(ended), minutes: ended.playedUntil ? Math.max(1, Math.round((ended.playedUntil.getTime() - ended.runningAt!.getTime()) / 60_000)) : 0 };
  }

  /** Our own team ends it, from the console. False = it was over already. */
  endByTeam(id: string) {
    return this.close(id, 'ended_by_team');
  }

  /** End a session once: state, hours, machine, trial pass and the log, together. False = it was over already. */
  private async close(id: string, reason: EndReason, error?: string): Promise<boolean> {
    // our side failed and nothing was played: that isn't a session the player had
    const failed = reason === 'boot_failed' || reason === 'never_connected';
    const s = await retrying(() =>
      this.prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ userId: string; regionId: string; gameSlug: string; plan: PlanId; vmName: string | null; queueEntryId: string | null; trialPassId: string | null; startedAt: Date; runningAt: Date | null; endedAt: Date; seconds: number | null }[]>`
          UPDATE "PlaySession" s SET "status" = ${failed ? 'failed' : 'ended'}::"SessionStatus", "endReason" = ${reason}, "failReason" = COALESCE(${error?.slice(0, 500) ?? null}, "failReason"), "updatedAt" = t.now,
            "endedAt" = GREATEST(t.now, "startedAt", "runningAt"),
            "playedUntil" = CASE WHEN "runningAt" IS NOT NULL THEN
              GREATEST("runningAt", LEAST(CASE WHEN ${reason === 'disconnected'}::boolean OR "lastSeenAt" < t.now - ${ms(AWAY_MS)} THEN "lastSeenAt" ELSE t.now END, "endsAt")) END
          FROM (SELECT clock_timestamp()::timestamptz(3) AS now) t
          WHERE s."id" = ${id} AND s."status" IN ('starting', 'running')
          RETURNING s."userId", s."regionId", s."gameSlug", s."plan", s."vmName", s."queueEntryId", s."trialPassId", s."startedAt", s."runningAt", s."endedAt", extract(epoch FROM s."playedUntil" - s."runningAt")::float8 AS seconds`;
        if (!row) return null;
        const rigName = await this.rigs.release(tx, id, reason === 'boot_failed' ? (error ?? 'failed to start') : undefined);
        const about = { userId: row.userId, regionId: row.regionId, queueEntryId: row.queueEntryId, sessionId: id, trialPassId: row.trialPassId, rigName, gameSlug: row.gameSlug };
        const played = row.seconds === null ? 0 : Math.round(row.seconds);
        const title = (await tx.game.findUnique({ where: { slug: row.gameSlug }, select: { title: true } }))?.title ?? null;
        const left = await this.leftAfter(tx, row, played);
        if (left !== null) await tx.$executeRaw`UPDATE "PlaySession" SET "secondsLeft" = ${left} WHERE "id" = ${id}`;
        const events: NewActivity[] = [{ type: failed ? 'session.failed' : 'session.ended', ...about, reason, data: { game: row.gameSlug, title, plan: row.plan, vm: row.vmName, startedAt: row.startedAt.toISOString(), playedFrom: row.runningAt?.toISOString() ?? null, endedAt: row.endedAt.toISOString(), playedSeconds: played, remainingSeconds: left, trial: !!row.trialPassId } }];
        if (row.trialPassId) {
          // used once it was played; otherwise the player still has what they paid for
          if (row.seconds !== null) await this.trial.used(tx, row.trialPassId, played, row.endedAt);
          else await this.trial.giveBack(tx, row.trialPassId);
          events.push({ type: row.seconds !== null ? 'trial.used' : 'trial.returned', ...about, reason, data: { seconds: played } });
        }
        await this.events.add(tx, events);
        return row;
      }),
    );
    if (!s) return false;
    this.log.log(`session ${id} over: ${reason}${s.seconds === null ? ', not played' : `, ${Math.round(s.seconds)} s played`}`);
    this.metrics.sessionsEnded.inc({ reason });
    this.usage.notify(s.userId);
    this.queue.changed(s.regionId, true);
    return true;
  }

  /** What the player has left: of the trial's minutes, or of the month's hours on the plan they have now. Null = no plan any more. */
  private async leftAfter(tx: Tx, s: { userId: string; trialPassId: string | null; endedAt: Date }, played: number) {
    if (s.trialPassId) {
      const pass = await tx.trialPass.findUniqueOrThrow({ where: { id: s.trialPassId }, select: { minutes: true } });
      return Math.max(0, pass.minutes * 60 - played);
    }
    const plan = activePlan(await tx.subscription.findUnique({ where: { userId: s.userId } }));
    return plan && Math.max(0, PLANS[plan].hoursPerMonth * 3600 - (await usedInMonth(tx, s.userId, s.endedAt)));
  }

  /* ---------- reading ---------- */

  /** Session state; while running, includes a fresh short-lived pass for the machine. */
  async get(userId: string, id: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id }, include: { game: { select: { slug: true, title: true, backdrop: true } }, region: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    const stream =
      s.status === 'running'
        ? {
            // direct-to-VM agent (null until the VM has a nimbus.io/public-ip annotation), or this API's own door to it
            url: s.streamUrl,
            // the relay for picture, sound and input, where the PCs have no address of their own
            ...(this.rigs.provider === 'managed' && relayFor(s.id)),
            // shared signaling server — always available
            signalingUrl: this.tokens.signalingUrl({ ip: s.vmIp ?? '', vm: s.vmName ?? 'local', region: s.regionId }),
            // the plan's limits, not the starting picture: the player may switch up to them while playing
            token: this.tokens.issue({ sid: s.id, uid: userId, vm: s.vmName ?? 'local', res: PLANS[s.plan].maxResolution, fps: PLANS[s.plan].maxFps }),
          }
        : null;
    return { ...withMessage(s), pictureLocked: !choosesPicture(s.plan), stream, launch: await this.launches.view(id), serverTime: new Date().toISOString() };
  }

  async history(userId: string) {
    const rows = await this.prisma.playSession.findMany({ where: { userId }, include: { game: { select: { slug: true, title: true, poster: true } }, region: true }, orderBy: { startedAt: 'desc' }, take: 50 });
    return rows.map(withMessage);
  }

  /** "Recently played" for the right panel. */
  recent(userId: string) {
    return this.prisma.libraryItem.findMany({ where: { userId, lastPlayed: { not: null } }, include: { game: publicGame }, orderBy: { lastPlayed: 'desc' }, take: 10 });
  }
}

/** The turn was used, given up or has run out. */
class TurnGone extends Error {}
/** The trial pass can't be used (any more). */
class PassGone extends Error {}

/** Players get a plain sentence; the technical reason stays with us. */
const withMessage = <T extends { status: string; endReason: string | null; failReason: string | null }>(s: T) => ({ ...s, failReason: s.status === 'failed' ? failMessage(s.endReason) : null });
