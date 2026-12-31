import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { Tx } from '../prisma/sql';
import { UsersService } from '../users/users.service';

const XP_PER_MINUTE = 2;
const XP_PER_LEVEL = 10_000;
const DAY = 864e5;
const IST_OFFSET_MS = 5.5 * 60 * 60_000;
/** The calendar day in India, like the monthly hours: someone who plays at 1 am plays "today", not on the UTC day before. */
export const dayKey = (d: Date) => Math.floor((d.getTime() + IST_OFFSET_MS) / DAY) * DAY;

@Injectable()
export class StatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
  ) {}

  /** Profile page: stats, level, streak week, achievements, recent badges, devices. */
  async overview(userId: string) {
    await this.users.ensure(userId);
    const [stats, achievements, devices, sessions] = await Promise.all([
      this.prisma.userStats.upsert({ where: { userId }, create: { userId }, update: {} }),
      this.prisma.achievement.findMany({ include: { users: { where: { userId } } }, orderBy: { xp: 'asc' } }),
      this.prisma.device.findMany({ where: { userId }, orderBy: { lastSeenAt: 'desc' } }),
      this.prisma.playSession.findMany({ where: { userId, runningAt: { gte: new Date(Date.now() - 8 * DAY) } }, select: { runningAt: true } }),
    ]);

    const played = new Set(sessions.map((s) => dayKey(s.runningAt!)));
    const today = dayKey(new Date());
    const week = Array.from({ length: 7 }, (_, i) => {
      const d = today - (6 - i) * DAY;
      return { day: new Date(d).toLocaleDateString('en', { weekday: 'narrow', timeZone: 'UTC' }), played: played.has(d) };
    });

    const list = achievements.map((a) => {
      const ua = a.users[0];
      return { id: a.id, title: a.title, description: a.description, icon: a.icon, tier: a.tier, goal: a.goal, progress: Math.min(100, Math.round(((ua?.progress ?? 0) / a.goal) * 100)), unlockedAt: ua?.unlockedAt ?? null };
    });

    return {
      level: stats.level,
      xp: stats.xp % XP_PER_LEVEL,
      xpGoal: XP_PER_LEVEL,
      totalHours: Math.round(stats.totalMinutes / 60),
      gamesPlayed: stats.gamesPlayed,
      achievementsUnlocked: list.filter((a) => a.unlockedAt).length,
      streak: { days: stats.currentStreak, longest: stats.longestStreak, week },
      achievements: list,
      recentBadges: list.filter((a) => a.unlockedAt).sort((a, b) => +b.unlockedAt! - +a.unlockedAt!).slice(0, 4),
      devices: devices.map((d) => ({ ...d, active: Date.now() - d.lastSeenAt.getTime() < 10 * 60_000 })),
    };
  }

  /**
   * A finished session: library playtime, XP, level, streak, games played, achievements. Runs inside the transaction
   * that notes the event as done (ActivityLog.once), so a session is counted once, whole or not at all.
   */
  async recordSession(tx: Tx, { userId, gameSlug, minutes, at }: { userId: string; gameSlug: string; minutes: number; at: Date }) {
    // two sessions of one player are counted one after the other
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
    await tx.$executeRaw`
      INSERT INTO "LibraryItem" ("userId", "gameSlug", "lastPlayed", "playtimeMinutes") VALUES (${userId}, ${gameSlug}, ${at}, ${minutes})
      ON CONFLICT ("userId", "gameSlug") DO UPDATE SET "lastPlayed" = GREATEST("LibraryItem"."lastPlayed", EXCLUDED."lastPlayed"), "playtimeMinutes" = "LibraryItem"."playtimeMinutes" + EXCLUDED."playtimeMinutes"`;

    const stats = await tx.userStats.upsert({ where: { userId }, create: { userId }, update: {} });
    const today = dayKey(at);
    const last = stats.lastPlayedDay?.getTime() ?? null;
    // an event that arrives late must not break a streak that has gone on since
    const streak = last !== null && last >= today ? stats.currentStreak : last === today - DAY ? stats.currentStreak + 1 : 1;
    const games = (await tx.playSession.findMany({ where: { userId, status: 'ended', runningAt: { not: null } }, distinct: ['gameSlug'], select: { gameSlug: true } })).length;
    const totalMinutes = stats.totalMinutes + minutes;

    const own = await tx.achievement.findMany({ where: { gameSlug }, select: { id: true } });
    let xp = stats.xp + minutes * XP_PER_MINUTE;
    xp += await this.progress(tx, userId, 'first-steps', 1, 'set');
    xp += await this.progress(tx, userId, 'marathon-player', Math.floor(totalMinutes / 60), 'set');
    xp += await this.progress(tx, userId, 'explorer', games, 'set');
    xp += await this.progress(tx, userId, 'on-fire', streak, 'set');
    for (const a of own) xp += await this.progress(tx, userId, a.id, 1, 'add');

    await tx.userStats.update({
      where: { userId },
      data: { xp, level: 1 + Math.floor(xp / XP_PER_LEVEL), totalMinutes, gamesPlayed: games, currentStreak: streak, longestStreak: Math.max(stats.longestStreak, streak), lastPlayedDay: new Date(Math.max(today, last ?? 0)) },
    });
  }

  /** Moves an achievement forward. Returns the XP it brings when it's unlocked by this. */
  private async progress(tx: Tx, userId: string, achievementId: string, value: number, mode: 'set' | 'add') {
    const a = await tx.achievement.findUnique({ where: { id: achievementId } });
    if (!a) return 0;
    const current = await tx.userAchievement.findUnique({ where: { userId_achievementId: { userId, achievementId } } });
    if (current?.unlockedAt) return 0;
    const progress = Math.min(a.goal, mode === 'add' ? (current?.progress ?? 0) + value : Math.max(current?.progress ?? 0, value));
    const unlockedAt = progress >= a.goal ? new Date() : null;
    await tx.userAchievement.upsert({ where: { userId_achievementId: { userId, achievementId } }, create: { userId, achievementId, progress, unlockedAt }, update: { progress, unlockedAt } });
    return unlockedAt ? a.xp : 0;
  }
}
