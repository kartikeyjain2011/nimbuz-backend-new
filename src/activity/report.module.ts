import { Controller, Get, Module, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PlanId, Prisma } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { type AuthUser, CurrentUser } from '../auth/auth';
import { AdminGuard } from '../common/admin.guard';
import { activePlan, PLANS } from '../common/plans';
import { PrismaService } from '../prisma/prisma.service';
import { monthWindow } from '../sessions/usage.service';
import { ActivityLog } from './activity-log.service';
import { liveNow } from './live';

class RangeDto {
  /** a player's id or e-mail address */
  @IsOptional() @IsString() @MaxLength(200) user?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) take?: number;
}

class EventsDto extends RangeDto {
  @IsOptional() @IsString() @MaxLength(100) session?: string;
  /** a type (session.ended) or the start of one (tamper.) */
  @IsOptional() @IsString() @MaxLength(60) type?: string;
}

type Player = { id: string; name: string | null; email: string | null; signedUpAt: Date; logins: number; lastLoginAt: Date | null; plan: PlanId | null; status: string | null; currentStart: Date | null; currentEnd: Date | null; usedSeconds: number; sessions: number; playedSeconds: number; lastPlayedAt: Date | null; trialPasses: number };

const and = (parts: (Prisma.Sql | false | undefined | '')[]) => Prisma.join([Prisma.sql`true`, ...parts.filter((p): p is Prisma.Sql => !!p)], ' AND ');

/** Everything that was measured, for the accounts in ADMIN_USER_IDS. Only reads. */
@ApiTags('report')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('infra/report')
export class ReportController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: ActivityLog,
  ) {}

  /** Everything that happens right now: who plays what on which PC, from where, how well it runs; PCs, signals, peak hours. */
  @Get('live')
  async live(@CurrentUser() { userId }: AuthUser) {
    await this.seen(userId, 'live');
    return liveNow(this.prisma);
  }

  /** For the website: may this account see the team's pages? Everybody else gets 403 from the guard, and there is no such page for them. */
  @Get('team')
  team() {
    return { team: true };
  }

  /** Who of us looked at players' data, at most one line an hour for each. */
  private seen(userId: string, reason: string) {
    return this.events.recordAtMost(60, { type: 'admin.viewed', userId, reason, data: { report: reason }, sessionId: null, rigName: userId });
  }

  /** One line per session: who, which game, waiting, start, end, time played, why it ended, hours left, picture, CPU and GPU, PC, server, device, address. */
  @Get('sessions')
  async sessions(@CurrentUser() { userId }: AuthUser, @Query() q: RangeDto) {
    await this.seen(userId, 'sessions');
    return this.prisma.$queryRaw`
      SELECT * FROM "SessionReport"
      WHERE ${and([q.user && Prisma.sql`(${q.user} IN ("userId", "email"))`, q.from && Prisma.sql`"startedAt" >= ${new Date(q.from)}`, q.to && Prisma.sql`"startedAt" < ${new Date(q.to)}`])}
      ORDER BY "startedAt" DESC LIMIT ${q.take ?? 100}`;
  }

  /** One line per player: sign-up, logins, plan with its start and end, hours used and left this month, time played in total. */
  @Get('players')
  async players(@CurrentUser() { userId }: AuthUser, @Query() q: RangeDto) {
    await this.seen(userId, 'players');
    const { start, end } = monthWindow();
    const rows = await this.prisma.$queryRaw<Player[]>`
      SELECT u."id", u."name", u."email", COALESCE((SELECT (e."data"->>'signedUpAt')::timestamptz FROM "PlayEvent" e WHERE e."sourceId" = 'user:' || u."id"), u."createdAt") AS "signedUpAt",
        COALESCE(l.n, 0) AS logins, l.last AS "lastLoginAt", s."plan", s."status", s."currentStart", s."currentEnd",
        COALESCE((SELECT m."usedSeconds" FROM "MonthlyUsage" m WHERE m."userId" = u."id" AND m."periodStart" = ${start}), 0) AS "usedSeconds",
        COALESCE(p.n, 0) AS sessions, COALESCE(p.seconds, 0) AS "playedSeconds", p.last AS "lastPlayedAt",
        (SELECT count(*)::int FROM "TrialPass" t WHERE t."userId" = u."id") AS "trialPasses"
      FROM "User" u
      LEFT JOIN "Subscription" s ON s."userId" = u."id"
      LEFT JOIN LATERAL (SELECT count(*)::int AS n, max(COALESCE((e."data"->>'signedInAt')::timestamptz, e."at")) AS last FROM "PlayEvent" e WHERE e."userId" = u."id" AND e."type" = 'auth.login') l ON true
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n, round(sum(extract(epoch FROM COALESCE(x."playedUntil", x."lastSeenAt") - x."runningAt")))::int AS seconds, max(COALESCE(x."playedUntil", x."lastSeenAt")) AS last
        FROM "PlaySession" x WHERE x."userId" = u."id" AND x."runningAt" IS NOT NULL) p ON true
      WHERE ${and([q.user && Prisma.sql`(${q.user} IN (u."id", u."email"))`, q.from && Prisma.sql`u."createdAt" >= ${new Date(q.from)}`, q.to && Prisma.sql`u."createdAt" < ${new Date(q.to)}`])}
      ORDER BY u."createdAt" DESC LIMIT ${q.take ?? 100}`;
    return rows.map(({ status, currentStart, currentEnd, usedSeconds, ...r }) => {
      const plan = r.plan && status ? activePlan({ plan: r.plan, status, currentEnd }) : null;
      const limitSeconds = plan ? PLANS[plan].hoursPerMonth * 3600 : 0;
      return { ...r, plan, planStatus: status, planFrom: currentStart, planUntil: currentEnd, month: { limitSeconds, usedSeconds, remainingSeconds: Math.max(0, limitSeconds - usedSeconds), resetsAt: end } };
    });
  }

  /** The activity log, newest first. */
  @Get('events')
  async activity(@CurrentUser() { userId }: AuthUser, @Query() q: EventsDto) {
    await this.seen(userId, 'events');
    const rows = await this.prisma.$queryRaw<{ seq: bigint }[]>`
      SELECT e."seq", e."at", e."type", e."userId", u."email", e."gameSlug", e."regionId", e."queueEntryId", e."sessionId", e."trialPassId", e."rigName", e."reason", e."data"
      FROM "PlayEvent" e LEFT JOIN "User" u ON u."id" = e."userId"
      WHERE ${and([
        q.user && Prisma.sql`(${q.user} IN (e."userId", u."email"))`,
        q.session && Prisma.sql`e."sessionId" = ${q.session}`,
        q.type && Prisma.sql`starts_with(e."type", ${q.type})`,
        q.from && Prisma.sql`e."at" >= ${new Date(q.from)}`,
        q.to && Prisma.sql`e."at" < ${new Date(q.to)}`,
      ])}
      ORDER BY e."seq" DESC LIMIT ${q.take ?? 200}`;
    return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
  }
}

@Module({ controllers: [ReportController], providers: [AdminGuard] })
export class ReportModule {}
