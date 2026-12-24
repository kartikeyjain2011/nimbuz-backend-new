import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PlanId } from '@prisma/client';
import { filter, from, map, merge, Observable, Subject, switchMap, timer } from 'rxjs';
import { PLANS, TRIAL } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';

const IST_OFFSET_MS = 5.5 * 60 * 60_000;

/** Start of the current calendar month and of the next one, in India time (the monthly hours reset at IST midnight on the 1st). */
export function monthWindow(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const start = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - IST_OFFSET_MS);
  const end = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1) - IST_OFFSET_MS);
  return { start, end };
}

/** Seconds of a session that fall inside [from, to): counted from runningAt (boot time is free) to endedAt or now. */
export function playedSeconds(s: { runningAt: Date | null; endedAt: Date | null }, from: Date, to: Date) {
  if (!s.runningAt) return 0;
  const a = Math.max(s.runningAt.getTime(), from.getTime());
  const b = Math.min((s.endedAt ?? to).getTime(), to.getTime());
  return Math.max(0, Math.floor((b - a) / 1000));
}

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
  active: null | { sessionId: string; game: { slug: string; title: string }; status: 'starting' | 'running'; runningAt: string | null; elapsedSeconds: number };
  serverTime: string;
};

/** Monthly gaming-hours accounting, computed from play sessions (so it can never drift from what was played). */
/** "2026-12" for the IST month that starts at `start`. */
export const monthKey = (start: Date) => {
  const ist = new Date(start.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
};

@Injectable()
export class UsageService implements OnModuleInit {
  private readonly log = new Logger(UsageService.name);
  /** userId of whoever's usage just changed (session started / went live / ended) — drives the live stream. */
  private readonly changes = new Subject<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly subs: SubscriptionsService,
  ) {}

  /** Usage changed (session started / went live / ended): push it live and store this month's totals. */
  notify(userId: string) {
    this.changes.next(userId);
    void this.record(userId).catch((e) => this.log.warn(`record usage ${userId}: ${(e as Error).message}`));
  }

  /** Backfill the table from existing sessions once at startup (idempotent — every row is recomputed). */
  async onModuleInit() {
    const rows = await this.prisma.playSession
      .findMany({ where: { runningAt: { not: null } }, select: { userId: true, runningAt: true, endedAt: true } })
      .catch(() => []);
    const months = new Map<string, Set<number>>();
    for (const s of rows) {
      const set = months.get(s.userId) ?? new Set<number>();
      for (const d of [s.runningAt!, s.endedAt ?? new Date()]) set.add(monthWindow(d).start.getTime());
      months.set(s.userId, set);
    }
    let n = 0;
    for (const [userId, starts] of months) {
      for (const t of starts) {
        const row = await this.record(userId, new Date(t)).catch(() => null);
        if (row) n++;
      }
    }
    if (n) this.log.log(`monthly usage: backfilled ${n} user-month row(s)`);
  }

  /**
   * Store one user's totals for the IST month containing `at` (default: now). Recomputed from PlaySession, so calling
   * it repeatedly (session events, the 30s sweeper, backfill) is safe and never double-counts.
   */
  async record(userId: string, at = new Date()) {
    const { start, end } = monthWindow(at);
    const until = new Date(Math.min(Date.now(), end.getTime()));
    const sessions = await this.prisma.playSession.findMany({
      where: { userId, runningAt: { not: null, lt: end }, OR: [{ endedAt: null }, { endedAt: { gt: start } }] },
      select: { runningAt: true, endedAt: true, plan: true },
      orderBy: { runningAt: 'asc' },
    });
    const counted = sessions.filter((s) => playedSeconds(s, start, until) > 0 || !s.endedAt);
    const usedSeconds = sessions.reduce((n, s) => n + playedSeconds(s, start, until), 0);
    // plan for the month: what they hold now (current month) or what their last session that month ran on
    const plan = (start.getTime() === monthWindow().start.getTime() ? await this.subs.plan(userId).catch(() => null) : null) ?? sessions.at(-1)?.plan ?? null;
    if (!sessions.length && !plan) return null; // never played and not subscribed: nothing to store

    const last = counted.at(-1);
    const data = {
      periodStart: start,
      periodEnd: end,
      plan,
      limitSeconds: plan ? PLANS[plan].hoursPerMonth * 3600 : 0,
      usedSeconds,
      sessionCount: counted.length,
      firstPlayedAt: counted[0]?.runningAt && counted[0].runningAt > start ? counted[0].runningAt : counted.length ? start : null,
      lastPlayedAt: last ? (last.endedAt && last.endedAt < end ? last.endedAt : until) : null,
    };
    return this.prisma.monthlyUsage.upsert({ where: { userId_month: { userId, month: monthKey(start) } }, create: { userId, month: monthKey(start), ...data }, update: data });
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
    );
  }

  async usage(userId: string, plan?: PlanId | null): Promise<Usage> {
    const now = new Date();
    const { start, end } = monthWindow(now);
    const [resolvedPlan, sessions] = await Promise.all([
      plan === undefined ? this.subs.plan(userId) : Promise.resolve(plan),
      this.prisma.playSession.findMany({
        where: { userId, runningAt: { not: null, lt: end }, OR: [{ endedAt: null }, { endedAt: { gt: start } }] },
        select: { runningAt: true, endedAt: true },
      }),
    ]);
    const active = await this.prisma.playSession.findFirst({
      where: { userId, status: { in: ['starting', 'running'] } },
      orderBy: { startedAt: 'desc' },
      select: { id: true, status: true, runningAt: true, trialPassId: true, game: { select: { slug: true, title: true } } },
    });
    // why the most recent session ended (e.g. "trial_over", "quota") — lets the stream page explain a kick
    const last = active ? null : await this.prisma.playSession.findFirst({ where: { userId, status: 'ended' }, orderBy: { endedAt: 'desc' }, select: { endReason: true, trialPassId: true } });

    const trialMode = !!active?.trialPassId;
    const elapsed = active?.runningAt ? Math.floor((now.getTime() - active.runningAt.getTime()) / 1000) : 0;
    // a trial session runs on the pass's fixed minutes, not on monthly plan hours
    const limitSeconds = trialMode ? TRIAL.minutes * 60 : resolvedPlan ? PLANS[resolvedPlan].hoursPerMonth * 3600 : 0;
    const usedSeconds = trialMode ? Math.min(limitSeconds, elapsed) : sessions.reduce((n, s) => n + playedSeconds(s, start, now), 0);
    return {
      plan: trialMode ? 'trial' : resolvedPlan,
      kind: trialMode ? 'trial' : 'plan',
      lastEndReason: last?.endReason ?? null,
      lastWasTrial: !!last?.trialPassId,
      limitSeconds,
      usedSeconds,
      remainingSeconds: Math.max(0, limitSeconds - usedSeconds),
      periodStart: start.toISOString(),
      resetsAt: end.toISOString(),
      active: active && {
        sessionId: active.id,
        game: active.game,
        status: active.status as 'starting' | 'running',
        runningAt: active.runningAt?.toISOString() ?? null,
        elapsedSeconds: active.runningAt ? Math.floor((now.getTime() - active.runningAt.getTime()) / 1000) : 0,
      },
      serverTime: now.toISOString(),
    };
  }
}
