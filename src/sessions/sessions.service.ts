import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PlanId } from '@prisma/client';
import { current, PLANS, tier, TRIAL } from '../common/plans';
import { GamesService } from '../games/games.service';
import { StreamTokenService } from '../infra/stream-token.service';
import { VmPoolService } from '../infra/vm-pool.service';
import { PrismaService } from '../prisma/prisma.service';
import { StatsService } from '../stats/stats.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { TrialService } from '../subscriptions/trial.service';
import { UsersService } from '../users/users.service';
import { monthWindow, UsageService } from './usage.service';

const AVG_SESSION_MIN = 45;
const READY_TTL_MS = 2 * 60_000;
const BOOT_GIVE_UP_MS = 5 * 60_000;
const MAX_SESSION_MS = Number(process.env.MAX_SESSION_HOURS ?? 8) * 60 * 60_000;

@Injectable()
export class SessionsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SessionsService.name);
  private sweeper?: NodeJS.Timeout;
  private readonly trialTimers = new Map<string, NodeJS.Timeout>();
  constructor(
    private readonly pool: VmPoolService,
    private readonly tokens: StreamTokenService,
    private readonly prisma: PrismaService,
    private readonly games: GamesService,
    private readonly subs: SubscriptionsService,
    private readonly stats: StatsService,
    private readonly users: UsersService,
    private readonly usage: UsageService,
    private readonly trial: TrialService,
  ) {}

  /** No queueing or starting once the month's gaming hours are used up. */
  private async assertHoursLeft(userId: string, plan: PlanId) {
    const u = await this.usage.usage(userId, plan);
    if (u.remainingSeconds <= 0) {
      throw new ForbiddenException({
        code: 'HOURS_EXHAUSTED',
        message: `You've used all ${PLANS[plan].hoursPerMonth} gaming hours for this month. They reset on ${new Date(u.resetsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })}.`,
        resetsAt: u.resetsAt,
      });
    }
  }

  async regions() {
    const regions = await this.prisma.region.findMany({ where: { online: true }, orderBy: { name: 'asc' } });
    const running = await this.prisma.playSession.groupBy({ by: ['regionId'], where: { status: { in: ['starting', 'running'] } }, _count: true });
    const waiting = await this.prisma.queueEntry.groupBy({ by: ['regionId'], where: { status: 'waiting' }, _count: true });
    const count = (rows: { regionId: string; _count: number }[], id: string) => rows.find((r) => r.regionId === id)?._count ?? 0;
    return regions.map((r) => {
      const load = count(running, r.id) / r.capacity;
      return { ...r, running: count(running, r.id), waiting: count(waiting, r.id), load: Math.min(1, load), status: load >= 1 ? 'full' : load > 0.75 ? 'busy' : 'available' };
    });
  }

  /** Join the queue for a game. Requires a plan that covers the game; higher plans get priority. `trial` uses a ₹99 pass instead. */
  async join(userId: string, slug: string, regionId: string, opts: { trial?: boolean } = {}) {
    await this.users.ensure(userId);
    if (opts.trial) return this.joinTrial(userId, slug, regionId);
    const [game, plan, region] = await Promise.all([this.games.get(slug), this.subs.plan(userId), this.prisma.region.findUnique({ where: { id: regionId } })]);
    if (!region?.online) throw new BadRequestException('Unknown or offline region');
    if (!plan) throw new ForbiddenException({ code: 'NO_PLAN', message: 'Subscribe to start playing', requiredPlan: current(game.requiredPlan) });
    if (tier(plan) < tier(game.requiredPlan)) throw new ForbiddenException({ code: 'UPGRADE_REQUIRED', message: `${game.title} needs the ${PLANS[current(game.requiredPlan)].name} plan`, requiredPlan: current(game.requiredPlan) });
    await this.assertHoursLeft(userId, plan);

    await this.prisma.queueEntry.updateMany({ where: { userId, status: { in: ['waiting', 'ready'] } }, data: { status: 'cancelled' } });
    const entry = await this.prisma.queueEntry.create({ data: { userId, gameSlug: game.slug, regionId, plan, priority: PLANS[plan].queuePriority } });
    await this.advance(regionId);
    return this.status(userId, entry.id);
  }

  /** Trial queue: needs an unused ₹99 pass and a Standard-tier game. Separate line from paying players. */
  private async joinTrial(userId: string, slug: string, regionId: string) {
    const [game, pass, region] = await Promise.all([this.games.get(slug), this.trial.usablePass(userId), this.prisma.region.findUnique({ where: { id: regionId } })]);
    if (!region?.online) throw new BadRequestException('Unknown or offline region');
    if (!pass) throw new ForbiddenException({ code: 'NO_TRIAL', message: `Buy a ${TRIAL.minutes}-minute trial pass to play` });
    if (tier(game.requiredPlan) > tier('trial')) {
      throw new ForbiddenException({ code: 'TRIAL_GAME', message: `${game.title} isn't included in the trial — pick another game, or get the ${PLANS[current(game.requiredPlan)].name} plan`, requiredPlan: current(game.requiredPlan) });
    }
    await this.prisma.queueEntry.updateMany({ where: { userId, status: { in: ['waiting', 'ready'] } }, data: { status: 'cancelled' } });
    const entry = await this.prisma.queueEntry.create({ data: { userId, gameSlug: game.slug, regionId, plan: 'trial', priority: 0, kind: 'trial', trialPassId: pass.id } });
    await this.advance(regionId);
    return this.status(userId, entry.id);
  }

  /**
   * Promote waiting entries to "ready" while the region has free rigs; expire stale "ready" slots.
   * Paying players (main queue) always go first; the trial queue only gets rigs when nobody paying is waiting,
   * and never more than TRIAL.maxConcurrent trial sessions at once.
   */
  private async advance(regionId: string) {
    await this.prisma.queueEntry.updateMany({ where: { regionId, status: 'ready', readyAt: { lt: new Date(Date.now() - READY_TTL_MS) } }, data: { status: 'expired' } });
    const region = await this.prisma.region.findUniqueOrThrow({ where: { id: regionId } });
    const ready = await this.prisma.queueEntry.count({ where: { regionId, status: 'ready' } });
    const poolFree = await this.pool.freeFor(regionId, 'basic').catch(() => null);
    let free =
      poolFree !== null
        ? poolFree - ready // real VMs: stopped, unleased rigs in this region
        : region.capacity - ready - (await this.prisma.playSession.count({ where: { regionId, status: { in: ['starting', 'running'] } } }));
    if (free <= 0) return;

    const next = await this.prisma.queueEntry.findMany({ where: { regionId, status: 'waiting', kind: 'main' }, orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }], take: free });
    if (next.length) await this.prisma.queueEntry.updateMany({ where: { id: { in: next.map((e) => e.id) } }, data: { status: 'ready', readyAt: new Date() } });
    free -= next.length;
    if (free <= 0 || (await this.prisma.queueEntry.count({ where: { regionId, status: 'waiting', kind: 'main' } }))) return;

    const trialsBusy =
      (await this.prisma.playSession.count({ where: { regionId, status: { in: ['starting', 'running'] }, trialPassId: { not: null } } })) +
      (await this.prisma.queueEntry.count({ where: { regionId, status: 'ready', kind: 'trial' } }));
    const trialSlots = Math.min(free, TRIAL.maxConcurrent - trialsBusy);
    if (trialSlots <= 0) return;
    const trials = await this.prisma.queueEntry.findMany({ where: { regionId, status: 'waiting', kind: 'trial' }, orderBy: { createdAt: 'asc' }, take: trialSlots });
    if (trials.length) await this.prisma.queueEntry.updateMany({ where: { id: { in: trials.map((e) => e.id) } }, data: { status: 'ready', readyAt: new Date() } });
  }

  async status(userId: string, id: string) {
    const entry = await this.prisma.queueEntry.findUnique({ where: { id }, include: { game: { select: { slug: true, title: true, backdrop: true } }, region: true } });
    if (!entry || entry.userId !== userId) throw new NotFoundException('Queue entry not found');
    if (entry.status === 'waiting') await this.advance(entry.regionId);
    const fresh = await this.prisma.queueEntry.findUniqueOrThrow({ where: { id }, include: { game: { select: { slug: true, title: true, backdrop: true } }, region: true } });

    const ahead =
      fresh.status === 'waiting'
        ? await this.prisma.queueEntry.count({
            // positions are per queue: trial players only count other trial players ahead of them
            where: { regionId: fresh.regionId, kind: fresh.kind, status: 'waiting', OR: [{ priority: { gt: fresh.priority } }, { priority: fresh.priority, createdAt: { lt: fresh.createdAt } }] },
          })
        : 0;
    const etaMinutes = fresh.status === 'waiting' ? Math.max(1, Math.round(((ahead + 1) * AVG_SESSION_MIN) / fresh.region.capacity)) : 0;
    return { ...fresh, position: fresh.status === 'waiting' ? ahead + 1 : 0, etaMinutes };
  }

  async leave(userId: string, id: string) {
    const r = await this.prisma.queueEntry.updateMany({ where: { id, userId, status: { in: ['waiting', 'ready'] } }, data: { status: 'cancelled' } });
    if (!r.count) throw new NotFoundException('Queue entry not found');
  }

  /** Turn a "ready" queue slot into a running session. */
  async start(userId: string, queueId: string, opts: { launcher?: string; resolution?: string; fps?: number; device?: { name: string; kind: string; userAgent?: string } }) {
    const entry = await this.prisma.queueEntry.findUnique({ where: { id: queueId } });
    if (!entry || entry.userId !== userId) throw new NotFoundException('Queue entry not found');
    if (entry.status !== 'ready') throw new BadRequestException(`Queue entry is ${entry.status}, not ready`);
    if (entry.kind !== 'trial') await this.assertHoursLeft(userId, entry.plan); // trials have their own fixed minutes
    if (await this.prisma.playSession.count({ where: { userId, status: { in: ['starting', 'running'] } } })) {
      throw new BadRequestException({ code: 'ALREADY_PLAYING', message: 'You already have a session running — end it first' });
    }

    const caps = PLANS[entry.plan];
    const device = opts.device
      ? await this.prisma.device.upsert({
          where: { userId_name: { userId, name: opts.device.name } },
          create: { userId, ...opts.device },
          update: { lastSeenAt: new Date(), userAgent: opts.device.userAgent },
        })
      : null;

    // claim the slot atomically so a double-click can't start two sessions (and lease two VMs)
    const claimed = await this.prisma.queueEntry.updateMany({ where: { id: queueId, status: 'ready' }, data: { status: 'started' } });
    if (!claimed.count) throw new BadRequestException('Queue entry was already started');
    // a trial pass starts exactly one session — claim it before creating the session
    if (entry.trialPassId) await this.trial.start(entry.trialPassId, queueId);

    const [session] = await this.prisma.$transaction([
      this.prisma.playSession.create({
        data: {
          userId,
          gameSlug: entry.gameSlug,
          regionId: entry.regionId,
          plan: entry.plan,
          launcher: opts.launcher,
          resolution: opts.resolution ?? caps.maxResolution,
          fps: Math.min(opts.fps ?? caps.maxFps, caps.maxFps),
          status: this.pool.enabled ? 'starting' : 'running',
          runningAt: this.pool.enabled ? null : new Date(),
          deviceId: device?.id,
          trialPassId: entry.trialPassId,
        },
      }),
    ]);
    if (entry.trialPassId) await this.prisma.trialPass.update({ where: { id: entry.trialPassId }, data: { sessionId: session.id } });
    this.usage.notify(userId);
    if (session.status === 'starting') void this.boot(session.id, entry.regionId, entry.plan, userId);
    else if (session.trialPassId) this.scheduleTrialEnd(userId, session.id, session.runningAt!);
    return this.get(userId, session.id);
  }

  /** Lease + boot a pool VM in the background; the client polls GET /sessions/:id. */
  private async boot(sessionId: string, regionId: string, plan: PlanId, userId: string) {
    try {
      const vm = await this.pool.acquire(regionId, plan, sessionId, userId);
      const r = await this.prisma.playSession.updateMany({
        where: { id: sessionId, status: 'starting' },
        data: {
          status: 'running',
          runningAt: new Date(), // the hour meter starts now, not while the rig was booting
          vmName: vm.name,
          vmIp: vm.publicIp ?? vm.ip,
          vmNode: vm.node,
          streamUrl: this.tokens.directUrl({ ip: vm.ip, publicIp: vm.publicIp, vm: vm.name, region: regionId }),
        },
      });
      this.usage.notify(userId);
      if (r.count && plan === 'trial') this.scheduleTrialEnd(userId, sessionId, new Date());
      if (!r.count) {
        // user left (or the sweeper gave up) while the VM was booting
        this.log.warn(`session ${sessionId} ended during boot — releasing ${vm.name}`);
        await this.pool.release(vm.name).catch((e) => this.log.error(`release ${vm.name} failed: ${(e as Error).message}`));
      }
    } catch (e) {
      this.log.error(`boot ${sessionId} failed: ${(e as Error).message}`);
      await this.prisma.playSession.updateMany({ where: { id: sessionId, status: 'starting' }, data: { status: 'failed', failReason: (e as Error).message, endedAt: new Date() } });
    }
  }

  /** Fail sessions stuck booting and end sessions nobody closed (tab closed, network lost), so rigs return to the pool. */
  private async sweep() {
    try {
      const stuck = await this.prisma.playSession.updateMany({
        where: { status: 'starting', startedAt: { lt: new Date(Date.now() - BOOT_GIVE_UP_MS) } },
        data: { status: 'failed', failReason: 'Timed out starting the rig', endedAt: new Date() },
      });
      if (stuck.count) this.log.warn(`failed ${stuck.count} sessions stuck starting`);
      const stale = await this.prisma.playSession.findMany({ where: { status: 'running', startedAt: { lt: new Date(Date.now() - MAX_SESSION_MS) } }, select: { id: true, userId: true } });
      for (const s of stale) await this.end(s.userId, s.id, 'max_length').catch((e) => this.log.error(`auto-end ${s.id}: ${(e as Error).message}`));

      // trial passes: backstop for the exact timer (e.g. after an API restart) — kick anyone past the trial minutes
      const overTrial = await this.prisma.playSession.findMany({
        where: { status: 'running', trialPassId: { not: null }, runningAt: { lte: new Date(Date.now() - TRIAL.minutes * 60_000) } },
        select: { id: true, userId: true },
      });
      for (const s of overTrial) await this.end(s.userId, s.id, 'trial_over').catch((e) => this.log.error(`trial-end ${s.id}: ${(e as Error).message}`));
      // re-arm exact timers for trials that are still running (timers don't survive a restart)
      const liveTrials = await this.prisma.playSession.findMany({ where: { status: 'running', trialPassId: { not: null }, runningAt: { not: null } }, select: { id: true, userId: true, runningAt: true } });
      for (const s of liveTrials) if (!this.trialTimers.has(s.id)) this.scheduleTrialEnd(s.userId, s.id, s.runningAt!);

      // monthly hours: end running sessions whose player just ran out of time (trials have their own limit above)
      const running = await this.prisma.playSession.findMany({ where: { status: 'running', runningAt: { not: null }, trialPassId: null }, select: { id: true, userId: true, plan: true } });
      for (const s of running) {
        const u = await this.usage.usage(s.userId, s.plan);
        await this.usage.record(s.userId).catch(() => null); // keep the stored monthly total current while they play
        if (u.remainingSeconds > 0) continue;
        this.log.log(`session ${s.id}: monthly hours used up — ending`);
        await this.end(s.userId, s.id, 'quota').catch((e) => this.log.error(`quota-end ${s.id}: ${(e as Error).message}`));
      }
    } catch (e) {
      this.log.error(`sweep failed: ${(e as Error).message}`);
    }
  }

  onModuleInit() {
    // every 30s: a player who runs out of hours is disconnected within half a minute
    this.sweeper = setInterval(() => void this.sweep(), 30_000);
  }

  onModuleDestroy() {
    clearInterval(this.sweeper);
    for (const t of this.trialTimers.values()) clearTimeout(t);
  }

  /** End a trial session exactly TRIAL.minutes after it became playable (the sweeper is the backstop). */
  private scheduleTrialEnd(userId: string, sessionId: string, runningAt: Date) {
    clearTimeout(this.trialTimers.get(sessionId));
    const ms = Math.max(0, runningAt.getTime() + TRIAL.minutes * 60_000 - Date.now());
    this.trialTimers.set(
      sessionId,
      setTimeout(() => {
        this.trialTimers.delete(sessionId);
        this.log.log(`trial session ${sessionId}: ${TRIAL.minutes} minutes up — ending`);
        void this.end(userId, sessionId, 'trial_over').catch((e) => this.log.error(`trial-end ${sessionId}: ${(e as Error).message}`));
      }, ms),
    );
  }

  /** Session state; while running, includes a fresh short-lived token for the streaming agent. */
  async get(userId: string, id: string) {
    const s = await this.prisma.playSession.findUnique({ where: { id }, include: { game: { select: { slug: true, title: true, backdrop: true } }, region: true } });
    if (!s || s.userId !== userId) throw new NotFoundException('Session not found');
    const stream =
      s.status === 'running'
        ? {
            // direct-to-VM agent (null until the VM has a nimbus.io/public-ip annotation)
            url: s.streamUrl,
            // shared signaling server — always available
            signalingUrl: this.tokens.signalingUrl({ ip: s.vmIp ?? '', vm: s.vmName ?? 'local', region: s.regionId }),
            token: this.tokens.issue({ sid: s.id, uid: userId, vm: s.vmName ?? 'local', res: s.resolution ?? PLANS[s.plan].maxResolution, fps: s.fps ?? PLANS[s.plan].maxFps }),
          }
        : null;
    return { ...s, stream };
  }

  async end(userId: string, id: string, reason: 'user' | 'quota' | 'max_length' | 'trial_over' = 'user') {
    const session = await this.prisma.playSession.findUnique({ where: { id } });
    if (!session || session.userId !== userId) throw new NotFoundException('Session not found');
    if (session.status === 'ended' || session.status === 'failed') return session;

    const endedAt = new Date();
    const minutes = Math.max(1, Math.round((endedAt.getTime() - (session.runningAt ?? session.startedAt).getTime()) / 60_000));
    // conditional so two concurrent "end" calls don't both count playtime
    const r = await this.prisma.playSession.updateMany({ where: { id, status: { in: ['starting', 'running'] } }, data: { status: 'ended', endedAt, endReason: reason } });
    const ended = await this.prisma.playSession.findUniqueOrThrow({ where: { id } });
    if (!r.count) return ended;
    clearTimeout(this.trialTimers.get(id));
    this.trialTimers.delete(id);
    // the trial pass is spent once its session ends — whether the time ran out or the player left early
    if (session.trialPassId) {
      const played = session.runningAt ? Math.min(TRIAL.minutes * 60, Math.round((endedAt.getTime() - session.runningAt.getTime()) / 1000)) : 0;
      await this.trial.finish(session.trialPassId, played).catch((e) => this.log.error(`trial finish ${session.trialPassId}: ${(e as Error).message}`));
    }
    this.usage.notify(userId);
    // a session that ran across midnight on the 1st also closes out last month's stored total
    if (session.runningAt && monthWindow(session.runningAt).start.getTime() !== monthWindow(endedAt).start.getTime()) {
      await this.usage.record(userId, session.runningAt).catch(() => null);
    }
    if (session.vmName) await this.pool.release(session.vmName).catch((e) => this.log.error(`release ${session.vmName} failed: ${(e as Error).message}`));
    if (session.status === 'starting') {
      await this.advance(session.regionId);
      return { ...ended, minutes: 0 };
    }

    await this.prisma.libraryItem.upsert({
      where: { userId_gameSlug: { userId, gameSlug: session.gameSlug } },
      create: { userId, gameSlug: session.gameSlug, lastPlayed: endedAt, playtimeMinutes: minutes },
      update: { lastPlayed: endedAt, playtimeMinutes: { increment: minutes } },
    });
    await this.stats.recordSession(userId, session.gameSlug, minutes);
    await this.advance(session.regionId);
    return { ...ended, minutes };
  }

  history(userId: string) {
    return this.prisma.playSession.findMany({ where: { userId }, include: { game: { select: { slug: true, title: true, poster: true } }, region: true }, orderBy: { startedAt: 'desc' }, take: 50 });
  }

  /** "Recently played" for the right panel. */
  recent(userId: string) {
    return this.prisma.libraryItem.findMany({ where: { userId, lastPlayed: { not: null } }, include: { game: true }, orderBy: { lastPlayed: 'desc' }, take: 10 });
  }
}
