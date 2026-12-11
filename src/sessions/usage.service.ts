import { Injectable } from '@nestjs/common';
import { PlanId } from '@prisma/client';
import { filter, from, map, merge, Observable, Subject, switchMap, timer } from 'rxjs';
import { PLANS } from '../common/plans';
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
  limitSeconds: number;
  usedSeconds: number;
  remainingSeconds: number;
  periodStart: string;
  resetsAt: string;
  active: null | { sessionId: string; game: { slug: string; title: string }; status: 'starting' | 'running'; runningAt: string | null; elapsedSeconds: number };
  serverTime: string;
};

/** Monthly gaming-hours accounting, computed from play sessions (so it can never drift from what was played). */
@Injectable()
export class UsageService {
  /** userId of whoever's usage just changed (session started / went live / ended) — drives the live stream. */
  private readonly changes = new Subject<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly subs: SubscriptionsService,
  ) {}

  notify(userId: string) {
    this.changes.next(userId);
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
      select: { id: true, status: true, runningAt: true, game: { select: { slug: true, title: true } } },
    });

    const limitSeconds = resolvedPlan ? PLANS[resolvedPlan].hoursPerMonth * 3600 : 0;
    const usedSeconds = sessions.reduce((n, s) => n + playedSeconds(s, start, now), 0);
    return {
      plan: resolvedPlan,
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
