import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LaunchService } from '../infra/launch.service';
import { RigsService } from '../infra/rigs.service';
import { pgCode } from '../prisma/sql';
import { PrismaService } from '../prisma/prisma.service';
import { StatsService } from '../stats/stats.service';
import { TrialService } from '../subscriptions/trial.service';
import { ActivityLog, type ActivityMessage } from '../activity/activity-log.service';
import { QueueService } from './queue.service';
import { SessionsService } from './sessions.service';
import { UsageService } from './usage.service';

/**
 * What has to happen without anyone asking: turns that run out, sessions whose time has come, machines to start and
 * stop. Every API process runs all of it. That is safe, because each step only changes a row that is still in the state
 * it expects, so whoever comes second finds nothing to do. It also means one process is enough: if the others die,
 * nothing is left lying around.
 */
@Injectable()
export class PlayWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(PlayWorker.name);
  private readonly me = randomUUID();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly busy = new Set<Promise<void>>();
  private closing = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly sessions: SessionsService,
    private readonly rigs: RigsService,
    private readonly usage: UsageService,
    private readonly events: ActivityLog,
    private readonly stats: StatsService,
    private readonly trial: TrialService,
    launches: LaunchService,
  ) {
    launches.closed = () => void this.sessions.endDue().catch((e) => this.log.error(`ending a closed session: ${(e as Error).message}`));
    events.on({ name: 'playtime', types: ['session.ended'], run: (e) => this.playtime(e) });
    events.on({ name: 'monthly-hours', types: ['session.playing', 'session.ended'], run: (e) => this.monthlyHours(e) });
    events.on({ name: 'quality', types: ['session.ended'], run: (e) => this.quality(e) });
    events.on({ name: 'trial-status', types: ['trial.started', 'trial.used', 'trial.returned'], run: async (e) => void (e.trialPassId && (await this.trial.mirrorPass(e.trialPassId))) });
  }

  onApplicationBootstrap() {
    void this.life().catch((e) => this.log.error(`api life: ${(e as Error).message}`));
    const tick = Number(this.config.get('PLAY_TICK_MS') ?? 2_000);
    this.every(tick, 'turns', () => this.queue.promoteDue());
    this.every(tick, 'sessions', async () => {
      await this.sessions.noteAway();
      await this.sessions.startClocks();
      await this.sessions.endDue();
    });
    this.every(tick, 'machines', async () => {
      await this.sessions.startMachines();
      for (const region of await this.rigs.stopDue()) this.queue.promoteSoon(region);
    });
    this.every(30_000, 'upkeep', async () => {
      await this.life();
      await this.rigs.sync();
      await this.sessions.endLost();
      await this.usage.recordLive();
      await this.events.tidy();
      await this.queue.measure();
      await this.plansOver();
    });
    this.every(60 * 60_000, 'old measurements', () => this.forgetSamples());
  }

  /** Runs a job again and again, never twice at once. A failure is logged and doesn't stop the next round. */
  private every(ms: number, name: string, job: () => Promise<unknown>) {
    const next = () => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        const run = job()
          .then(
            () => {},
            (e) => this.log.error(`${name}: ${(e as Error).message}`),
          )
          .finally(() => {
            this.busy.delete(run);
            if (!this.closing) next();
          });
        this.busy.add(run);
      }, ms);
      this.timers.add(timer);
    };
    next();
  }

  /** The server is stopping: let what is under way finish, start nothing new. */
  async onModuleDestroy() {
    this.closing = true;
    this.timers.forEach(clearTimeout);
    await Promise.all(this.busy);
    await this.prisma.workerLease.deleteMany({ where: { name: `api:${this.me}` } }).catch(() => {});
  }

  /**
   * Each API process renews a lease of its own. One that is still there 90 s after the last renewal belongs to a process
   * that died without shutting down. Whoever notices first writes the crash down.
   */
  private async life() {
    if (this.closing) return;
    const dead = await this.prisma.$queryRaw<{ holder: string; until: Date }[]>`
      DELETE FROM "WorkerLease" WHERE "name" LIKE 'api:%' AND "name" <> ${'api:' + this.me} AND "until" < clock_timestamp()
      RETURNING "holder", "until"`;
    await this.events.record(
      dead.map((d) => ({ type: 'crash.api_restart' as const, userId: null, sourceId: `api-dead:${d.holder}:${d.until.toISOString()}`, data: { process: d.holder, lastAliveAt: new Date(d.until.getTime() - 90_000).toISOString() } })),
    );
    await this.prisma.$executeRaw`
      INSERT INTO "WorkerLease" ("name", "holder", "until") VALUES (${'api:' + this.me}, ${this.me}, clock_timestamp() + interval '90 seconds')
      ON CONFLICT ("name") DO UPDATE SET "until" = EXCLUDED."until", "holder" = EXCLUDED."holder"`;
  }

  /* ---------- what follows from a session (see ActivityLog) ---------- */

  /** Library, XP, streak and achievements: exactly once per session. */
  private async playtime(e: ActivityMessage) {
    const seconds = Number(e.data.playedSeconds ?? 0);
    const userId = e.userId;
    if (!userId || seconds <= 0) return;
    await this.events
      .once('playtime', e.id, (tx) => this.stats.recordSession(tx, { userId, gameSlug: String(e.data.game), minutes: Math.max(1, Math.round(seconds / 60)), at: new Date(e.at) }))
      .catch((err) => {
        if (pgCode(err) !== '23503') throw err; // 23503: the account was deleted meanwhile
      });
  }

  /** A session that ran past midnight on the 1st belongs to both months. */
  private async monthlyHours(e: ActivityMessage) {
    if (!e.userId || !e.sessionId) return;
    const s = await this.prisma.playSession.findUnique({ where: { id: e.sessionId }, select: { runningAt: true, playedUntil: true } });
    if (!s?.runningAt) return;
    await this.usage.record(e.userId, s.runningAt);
    if (s.playedUntil) await this.usage.record(e.userId, s.playedUntil);
  }

  /**
   * What the session was like, in one line that stays after its samples are deleted. Averages are weighted by the length
   * of each interval; the picture size is the one that was shown the longest. No samples: no line.
   */
  private async quality(e: ActivityMessage) {
    if (!e.sessionId) return;
    await this.prisma.$executeRaw`
      INSERT INTO "SessionQuality" ("sessionId", "measuredSeconds", "fpsAverage", "fpsLowest", "pingAverageMs", "pingHighestMs", "lossPercent", "bitrateKbps", "freezes", "width", "height",
        "cpuAverage", "cpuHighest", "gpuAverage", "gpuHighest", "gpuMemHighestMiB", "gpuTempHighestC")
      SELECT p."id", COALESCE(v.seconds, 0), v.fps, v.fps_low, v.ping, v.ping_high, v.loss, v.kbps, v.freezes, size."width", size."height", h.cpu, h.cpu_high, h.gpu, h.gpu_high, h.mem, h.temp
      FROM "PlaySession" p
      LEFT JOIN LATERAL (
        SELECT sum("seconds") AS seconds, sum("fps" * "seconds") / sum("seconds") AS fps, min("fps") AS fps_low,
          sum("pingMs" * "seconds") / NULLIF(sum("seconds") FILTER (WHERE "pingMs" IS NOT NULL), 0) AS ping, max("pingMs") AS ping_high,
          sum("lossPercent" * "seconds") / sum("seconds") AS loss, round(sum("bitrateKbps" * "seconds") / sum("seconds"))::int AS kbps, sum("freezes")::int AS freezes
        FROM "StreamSample" WHERE "sessionId" = p."id") v ON true
      LEFT JOIN LATERAL (SELECT "width", "height" FROM "StreamSample" WHERE "sessionId" = p."id" GROUP BY 1, 2 ORDER BY sum("seconds") DESC LIMIT 1) size ON true
      LEFT JOIN LATERAL (
        SELECT count(*) AS n, avg("cpuPercent") AS cpu, max("cpuPercent") AS cpu_high, avg("gpuPercent") AS gpu, max("gpuPercent") AS gpu_high, max("gpuMemMiB") AS mem, max("gpuTempC") AS temp
        FROM "HostSample" WHERE "sessionId" = p."id") h ON true
      WHERE p."id" = ${e.sessionId} AND (v.seconds IS NOT NULL OR h.n > 0)
      ON CONFLICT ("sessionId") DO UPDATE SET "measuredSeconds" = EXCLUDED."measuredSeconds", "fpsAverage" = EXCLUDED."fpsAverage", "fpsLowest" = EXCLUDED."fpsLowest", "pingAverageMs" = EXCLUDED."pingAverageMs",
        "pingHighestMs" = EXCLUDED."pingHighestMs", "lossPercent" = EXCLUDED."lossPercent", "bitrateKbps" = EXCLUDED."bitrateKbps", "freezes" = EXCLUDED."freezes", "width" = EXCLUDED."width", "height" = EXCLUDED."height",
        "cpuAverage" = EXCLUDED."cpuAverage", "cpuHighest" = EXCLUDED."cpuHighest", "gpuAverage" = EXCLUDED."gpuAverage", "gpuHighest" = EXCLUDED."gpuHighest", "gpuMemHighestMiB" = EXCLUDED."gpuMemHighestMiB",
        "gpuTempHighestC" = EXCLUDED."gpuTempHighestC", "updatedAt" = now()`;
  }

  /* ---------- plans and old measurements ---------- */

  /** Paid time that ran out without a renewal. A subscription that renews by itself is over once Razorpay says so. */
  private async plansOver() {
    const over = await this.prisma.$queryRaw<{ userId: string; plan: string; currentEnd: Date; razorpaySubscriptionId: string }[]>`
      SELECT "userId", "plan"::text, "currentEnd", "razorpaySubscriptionId" FROM "Subscription" s
      WHERE "currentEnd" <= now() AND ("razorpaySubscriptionId" LIKE 'order!_%' ESCAPE '!' OR "status" IN ('cancelled', 'completed', 'expired', 'halted'))
        AND NOT EXISTS (SELECT 1 FROM "PlayEvent" e WHERE e."sourceId" = 'plan-over:' || s."razorpaySubscriptionId" || ':' || floor(extract(epoch FROM s."currentEnd"))::bigint)
      ORDER BY "currentEnd" LIMIT 500`;
    await this.events.record(
      over.map((s) => ({ type: 'subscription.ended' as const, userId: s.userId, sourceId: `plan-over:${s.razorpaySubscriptionId}:${Math.floor(s.currentEnd.getTime() / 1000)}`, data: { plan: s.plan, endedAt: s.currentEnd.toISOString() } })),
    );
  }

  /** The 10-second numbers of a session are kept for SAMPLES_KEEP_DAYS; its summary stays. From where somebody played: ADDRESS_KEEP_DAYS. */
  private async forgetSamples() {
    const days = Number(this.config.get('SAMPLES_KEEP_DAYS') ?? 90);
    await this.prisma.$executeRaw`DELETE FROM "StreamSample" WHERE "at" < now() - ${days}::int * interval '1 day'`;
    await this.prisma.$executeRaw`DELETE FROM "HostSample" WHERE "at" < now() - ${days}::int * interval '1 day'`;
    await this.prisma.$executeRaw`DELETE FROM "ClientAddress" WHERE "lastAt" < now() - ${Number(this.config.get('ADDRESS_KEEP_DAYS') ?? 180)}::int * interval '1 day'`;
  }
}
