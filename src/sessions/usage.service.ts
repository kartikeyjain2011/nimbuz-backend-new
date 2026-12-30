import { ForbiddenException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PlanId } from '@prisma/client';
import { filter, from, map, merge, Observable, Subject, switchMap, takeUntil, timer } from 'rxjs';
import { PLANS } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../prisma/sql';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { AWAY_MS } from './play.rules';

const IST_OFFSET_MS = 5.5 * 60 * 60_000;

/** Start of the current calendar month and of the next one, in India time (the monthly hours reset at IST midnight on the 1st). */
export function monthWindow(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const start = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET_MS);
  const end = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1) - IST_OFFSET_MS);
  return { start, end };
}

type Played = { runningAt: Date | null; endedAt: Date | null; playedUntil?: Date | null; lastSeenAt?: Date | null };

/** Up to when a session counts: its end; while it runs, now, or when the player was last there if they've gone. */
function countedUntil(s: Played, now: Date) {
  if (s.playedUntil ?? s.endedAt) return (s.playedUntil ?? s.endedAt)!;
  return s.lastSeenAt && now.getTime() - s.lastSeenAt.getTime() > AWAY_MS ? s.lastSeenAt : now;
}

/** Seconds of a session that fall inside [from, to), counted from the first picture (starting up is free). */
export function playedSeconds(s: Played, from: Date, to: Date) {
  if (!s.runningAt) return 0;
  const a = Math.max(s.runningAt.getTime(), from.getTime());
  const b = Math.min(countedUntil(s, to).getTime(), to.getTime());
  return Math.max(0, Math.floor((b - a) / 1000));
}
const played = { runningAt: true, endedAt: true, playedUntil: true, lastSeenAt: true } as const;
/** A trial session runs on its own ₹99 minutes and never uses up a plan's hours. */
const onPlan = { trialPassId: null, plan: { not: 'trial' } } as const;

export type Usage = {
  plan: PlanId | null;
  /** 'trial' while a ₹99 trial session runs (limit = the trial minutes) */
  kind: 'plan' | 'trial';
  lastEndReason: string | null;
  lastWasTrial: boolean;
  limitSeconds: number;
  usedSeconds: number;
  remainingSeconds: number;
  periodStart: string;
  resetsAt: string;
  active: null | { sessionId: string; game: { slug: string; title: string }; status: 'starting' | 'running'; trial: boolean; runningAt: string | null; endsAt: string | null; elapsedSeconds: number };
  serverTime: string;
};

/** Seconds of the plan's hours used in the month `at` falls in, up to then. */
export async function usedInMonth(db: Tx, userId: string, at: Date) {
  const { start, end } = monthWindow(at);
  const sessions = await db.playSession.findMany({ where: { userId, ...onPlan, runningAt: { not: null, lt: end }, OR: [{ endedAt: null }, { endedAt: { gt: start } }] }, select: played });
  return sessions.reduce((n, s) => n + playedSeconds(s, start, at), 0);
}

/** "2026-12" for the IST month that starts at `start`. */
export const monthKey = (start: Date) => {
  const ist = new Date(start.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** Monthly gaming hours, always worked out from the sessions themselves, so they can't drift from what was played. */
@Injectable()
export class UsageService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger(UsageService.name);
  /** userId of whoever's usage just changed (session started / went live / ended) — drives the live stream. */
  private readonly changes = new Subject<string>();
  private readonly closing = new Subject<void>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly subs: SubscriptionsService,
  ) {}

  /** Usage changed (session started / went live / ended): push it to the player's open pages. */
  notify(userId: string) {
    this.changes.next(userId);
  }

  /** No queueing or starting once the month's gaming hours are used up. */
  refuseWithoutHours(u: Usage, plan: PlanId) {
    if (u.remainingSeconds > 0) return;
    throw new ForbiddenException({
      code: 'HOURS_EXHAUSTED',
      message: `You've used all ${PLANS[plan].hoursPerMonth} gaming hours for this month. They reset on ${new Date(u.resetsAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })}.`,
      resetsAt: u.resetsAt,
    });
  }

  /** Months that were played but have no stored total yet (normally none). */
  async onApplicationBootstrap() {
    const rows = await this.prisma
      .$queryRaw<{ userId: string; at: Date }[]>`
        SELECT DISTINCT s."userId", m.at FROM "PlaySession" s
        CROSS JOIN LATERAL (VALUES (s."runningAt"), (COALESCE(s."playedUntil", s."runningAt"))) AS m(at)
        WHERE s."runningAt" > now() - interval '400 days'
          AND NOT EXISTS (SELECT 1 FROM "MonthlyUsage" u WHERE u."userId" = s."userId" AND m.at >= u."periodStart" AND m.at < u."periodEnd")
        LIMIT 5000`
      .catch(() => []);
    const months = new Map(rows.map((r) => [`${r.userId} ${monthKey(monthWindow(r.at).start)}`, r]));
    for (const { userId, at } of months.values()) await this.record(userId, at).catch((e) => this.log.warn(`monthly hours of ${userId}: ${(e as Error).message}`));
    if (months.size) this.log.log(`monthly hours: filled in ${months.size} missing month(s)`);
  }

  onModuleDestroy() {
    this.closing.next();
  }

  /**
   * Store one user's totals for the IST month containing `at` (default: now). Worked out from the sessions every time,
   * so calling it again is safe and never counts anything twice.
   */
  async record(userId: string, at = new Date()) {
    const { start, end } = monthWindow(at);
    const thisMonth = start.getTime() === monthWindow().start.getTime();
    const held = thisMonth ? await this.subs.plan(userId).catch(() => null) : null;
    return this.prisma.$transaction(async (tx) => {
      // one at a time per player: a slower, older count must not overwrite a newer one
      const [user] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
      if (!user) return null;
      const until = new Date(Math.min(Date.now(), end.getTime()));
      const sessions = await tx.playSession.findMany({
        where: { userId, ...onPlan, runningAt: { not: null, lt: end }, OR: [{ endedAt: null }, { endedAt: { gt: start } }] },
        select: { ...played, plan: true },
        orderBy: { runningAt: 'asc' },
      });
      const counted = sessions.filter((s) => playedSeconds(s, start, until) > 0 || !s.endedAt);
      // plan for the month: what they hold now (current month) or what their last session that month ran on
      const plan = held ?? sessions.at(-1)?.plan ?? null;
      if (!sessions.length && !plan) return null; // never played and not subscribed: nothing to store

      const last = counted.at(-1);
      const data = {
        periodStart: start,
        periodEnd: end,
        plan,
        limitSeconds: plan ? PLANS[plan].hoursPerMonth * 3600 : 0,
        usedSeconds: sessions.reduce((n, s) => n + playedSeconds(s, start, until), 0),
        sessionCount: counted.length,
        firstPlayedAt: counted[0] ? (counted[0].runningAt! > start ? counted[0].runningAt : start) : null,
        lastPlayedAt: last ? new Date(Math.min(countedUntil(last, until).getTime(), until.getTime())) : null,
      };
      return tx.monthlyUsage.upsert({ where: { userId_month: { userId, month: monthKey(start) } }, create: { userId, month: monthKey(start), ...data }, update: data });
    });
  }

  /** Keep the stored totals of everyone who is playing right now up to date. */
  async recordLive() {
    const players = await this.prisma.playSession.findMany({ where: { status: 'running', ...onPlan, runningAt: { not: null } }, select: { userId: true } });
    const next = async () => {
      for (let p = players.pop(); p; p = players.pop()) await this.record(p.userId).catch((e) => this.log.warn(`monthly hours: ${(e as Error).message}`));
    };
    await Promise.all([next(), next(), next(), next()]);
  }

  /** Month-by-month history (newest first) — current month includes the live session up to now. */
  async history(userId: string, months = 12) {
    await this.record(userId).catch(() => null);
    const rows = await this.prisma.monthlyUsage.findMany({ where: { userId }, orderBy: { month: 'desc' }, take: months });
    return rows.map((r) => ({ ...r, remainingSeconds: Math.max(0, r.limitSeconds - r.usedSeconds) }));
  }

  /**
   * Live usage for one user: pushed immediately, on every session change, and every 15s as a heartbeat.
   * Delivered as server-sent events (GET /v1/usage/stream); the browser ticks the clock locally in between.
   */
  stream(userId: string): Observable<{ data: Usage }> {
    return merge(timer(0, 15_000), this.changes.pipe(filter((id) => id === userId))).pipe(
      switchMap(() => from(this.usage(userId))),
      map((data) => ({ data })),
      takeUntil(this.closing), // the server is stopping: the browser reconnects to another one
    );
  }

  async usage(userId: string, plan?: PlanId | null): Promise<Usage> {
    const now = new Date();
    const { start, end } = monthWindow(now);
    const [resolvedPlan, used, active, last] = await Promise.all([
      plan === undefined ? this.subs.plan(userId) : Promise.resolve(plan),
      usedInMonth(this.prisma, userId, now),
      this.prisma.playSession.findFirst({
        where: { userId, status: { in: ['starting', 'running'] } },
        select: { id: true, status: true, ...played, endsAt: true, trialPass: { select: { minutes: true } }, game: { select: { slug: true, title: true } } },
      }),
      // why the most recent session ended (e.g. "trial_over", "quota") — lets the stream page explain a kick
      this.prisma.playSession.findFirst({ where: { userId, status: 'ended' }, orderBy: { endedAt: 'desc' }, select: { endReason: true, trialPassId: true } }),
    ]);

    const elapsed = active ? playedSeconds(active, new Date(0), now) : 0;
    const pass = active?.trialPass;
    const limitSeconds = pass ? pass.minutes * 60 : resolvedPlan ? PLANS[resolvedPlan].hoursPerMonth * 3600 : 0;
    const usedSeconds = pass ? Math.min(limitSeconds, elapsed) : used;
    return {
      plan: pass ? 'trial' : resolvedPlan,
      kind: pass ? 'trial' : 'plan',
      lastEndReason: (!active && last?.endReason) || null,
      lastWasTrial: !active && !!last?.trialPassId,
      limitSeconds,
      usedSeconds,
      remainingSeconds: Math.max(0, limitSeconds - usedSeconds),
      periodStart: start.toISOString(),
      resetsAt: end.toISOString(),
      active: active && {
        sessionId: active.id,
        game: active.game,
        status: active.status as 'starting' | 'running',
        trial: !!pass,
        runningAt: active.runningAt?.toISOString() ?? null,
        endsAt: active.endsAt?.toISOString() ?? null,
        elapsedSeconds: elapsed,
      },
      serverTime: now.toISOString(),
    };
  }
}
