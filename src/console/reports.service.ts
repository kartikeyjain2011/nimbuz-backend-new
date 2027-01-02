import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanId, Prisma } from '@prisma/client';
import { activePlan, PLANS, PRICES } from '../common/plans';
import { countedUp } from '../infra/attempts';
import { InventoryService } from '../infra/inventory.service';
import { CPUS, loadOf, PcLoadService } from '../infra/pc-load.service';
import { PrismaService } from '../prisma/prisma.service';
import { monthWindow } from '../sessions/usage.service';
import { SIGNALS } from './live';

type Row = Record<string, unknown>;
export type Range = { from?: string; to?: string; take?: number; skip?: number; /** what somebody typed into the search field */ q?: string };

const and = (parts: (Prisma.Sql | false | undefined | '' | null)[]) => Prisma.join([Prisma.sql`true`, ...parts.filter((p): p is Prisma.Sql => !!p)], ' AND ');
/** What somebody typed, for ILIKE: a % or _ of theirs is a letter and no wildcard. */
export const holding = (text: string) => `%${text.trim().replace(/[\\%_]/g, '\\$&')}%`;
/** Curves are drawn a few hundred pixels wide: more points than this only cost time. */
const POINTS = 240;
const INDIA = 'Asia/Kolkata';
const today = Prisma.sql`(date_trunc('day', now() AT TIME ZONE ${INDIA}) AT TIME ZONE ${INDIA})`;

export type PlayersBy = 'new' | 'played' | 'hours';

/** What the team sees in its console. Only reads; every number comes from the rows themselves, nothing is estimated. */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly load: PcLoadService,
    private readonly inventory: InventoryService,
    private readonly config: ConfigService,
  ) {}

  /* ---------- sessions ---------- */

  /** One line per session: who, which game, waiting, start, end, time played, why it ended, picture, CPU and GPU, PC, server, device, address. */
  sessions(r: Range & { user?: string; pc?: string; game?: string }) {
    const like = r.q?.trim() && holding(r.q);
    return this.prisma.$queryRaw<Row[]>`
      SELECT * FROM "SessionReport"
      WHERE ${and([
        r.user && Prisma.sql`(${r.user} IN ("userId", "email"))`,
        r.pc && Prisma.sql`"machine" = ${r.pc}`,
        r.game && Prisma.sql`"gameSlug" = ${r.game}`,
        r.from && Prisma.sql`"startedAt" >= ${new Date(r.from)}`,
        r.to && Prisma.sql`"startedAt" < ${new Date(r.to)}`,
        like && Prisma.sql`("player" ILIKE ${like} OR "email" ILIKE ${like} OR "game" ILIKE ${like} OR "machine" ILIKE ${like} OR "server" ILIKE ${like} OR "device" ILIKE ${like} OR "ip" ILIKE ${like} OR "endReason" ILIKE ${like} OR "userId" = ${r.q!.trim()} OR "id" = ${r.q!.trim()})`,
      ])}
      ORDER BY "startedAt" DESC, "id" LIMIT ${r.take ?? 100} OFFSET ${r.skip ?? 0}`;
  }

  /** Everything about one session: its line, what happened in it step by step, how the picture and the PC were all the time, its addresses. */
  async session(id: string) {
    const [session] = await this.prisma.$queryRaw<Row[]>`
      SELECT r.*, s."queueEntryId", s."connectedAt", s."bootAttempts", s."lastSeenAt", s."endsAt", g."poster", g."backdrop", l."state" AS "gameState", l."reason" AS "gameProblem", l."signInSeconds", l."signedInAt", l."ownedAt", l."verifiedAt", l."reloadsAsked", l."blocked", l."blockedTitle"
      FROM "SessionReport" r JOIN "PlaySession" s ON s."id" = r."id" JOIN "Game" g ON g."slug" = r."gameSlug" LEFT JOIN "GameLaunch" l ON l."sessionId" = r."id" WHERE r."id" = ${id}`;
    if (!session) throw new NotFoundException('There is no such session');
    const [events, stream, pc, addresses] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`
        SELECT e."at", e."type", e."reason", e."rigName" AS "pc", e."data" FROM "PlayEvent" e
        WHERE e."sessionId" = ${id} OR (e."queueEntryId" IS NOT NULL AND e."queueEntryId" = ${(session.queueEntryId as string | null) ?? ''}) ORDER BY e."seq" LIMIT 500`,
      this.prisma.$queryRaw<Row[]>`
        WITH span AS (SELECT min("at") AS a, GREATEST(max("at") - min("at"), interval '20 minutes') / ${POINTS}::int AS step FROM "StreamSample" WHERE "sessionId" = ${id})
        SELECT date_bin(span.step, x."at", span.a) AS "at", avg(x."fps")::float8 AS "fps", min(x."fps")::float8 AS "fpsLowest", avg(x."pingMs")::float8 AS "pingMs", max(x."lossPercent")::float8 AS "lossPercent",
          avg(x."bitrateKbps")::float8 AS "bitrateKbps", max(x."height") AS "height", sum(x."freezes")::int AS "freezes"
        FROM "StreamSample" x, span WHERE x."sessionId" = ${id} GROUP BY 1 ORDER BY 1`,
      this.prisma.$queryRaw<Row[]>`
        WITH span AS (SELECT min("at") AS a, GREATEST(max("at") - min("at"), interval '20 minutes') / ${POINTS}::int AS step FROM "HostSample" WHERE "sessionId" = ${id})
        SELECT date_bin(span.step, x."at", span.a) AS "at", avg(x."gpuPercent")::float8 AS "gpu", max(x."gpuPercent")::float8 AS "gpuHighest", avg(x."encoderPercent")::float8 AS "encoder", avg(x."cpuPercent")::float8 AS "cpu",
          max(x."gpuMemMiB") AS "gpuMemMiB", max(x."gpuTempC")::float8 AS "gpuTempC"
        FROM "HostSample" x, span WHERE x."sessionId" = ${id} GROUP BY 1 ORDER BY 1`,
      this.addressesOf(Prisma.sql`a."sessionId" = ${id}`),
    ]);
    return { session, events: await countedUp(this.prisma, events.map((e) => ({ ...e, type: String(e.type), sessionId: id as string | null, data: e.data }))), stream, pc, addresses };
  }

  /* ---------- players ---------- */

  /** One line per player: sign-up, logins, plan, hours used and left this month, time played in total, where from and with what. */
  async players(r: Range & { user?: string; by?: PlayersBy; plan?: 'yes' | 'no' }) {
    const { start, end } = monthWindow();
    const like = r.q?.trim() && holding(r.q);
    const order = { new: Prisma.sql`u."createdAt" DESC`, played: Prisma.sql`p."last" DESC NULLS LAST, u."createdAt" DESC`, hours: Prisma.sql`p."seconds" DESC NULLS LAST, u."createdAt" DESC` }[r.by ?? 'new'];
    const rows = await this.prisma.$queryRaw<(Row & { id: string; email: string | null; plan: PlanId | null; status: string | null; currentStart: Date | null; currentEnd: Date | null; usedSeconds: number })[]>`
      WITH played AS (
        SELECT x."userId", count(*)::int AS n, round(sum(extract(epoch FROM COALESCE(x."playedUntil", x."lastSeenAt") - x."runningAt")))::int AS seconds, max(COALESCE(x."playedUntil", x."lastSeenAt")) AS last
        FROM "PlaySession" x WHERE x."runningAt" IS NOT NULL GROUP BY 1),
      page AS (
        SELECT u."id", row_number() OVER (ORDER BY ${order}, u."id") AS place, p.n, p.seconds, p.last FROM "User" u LEFT JOIN played p ON p."userId" = u."id" LEFT JOIN "Subscription" s ON s."userId" = u."id"
        WHERE ${and([
          r.user && Prisma.sql`(${r.user} IN (u."id", u."email"))`,
          r.from && Prisma.sql`u."createdAt" >= ${new Date(r.from)}`,
          r.to && Prisma.sql`u."createdAt" < ${new Date(r.to)}`,
          r.plan === 'yes' && Prisma.sql`s."currentEnd" > now()`,
          r.plan === 'no' && Prisma.sql`(s."currentEnd" IS NULL OR s."currentEnd" <= now())`,
          like && Prisma.sql`(u."name" ILIKE ${like} OR u."email" ILIKE ${like} OR u."username" ILIKE ${like} OR u."phone" ILIKE ${like} OR u."id" = ${r.q!.trim()} OR EXISTS (SELECT 1 FROM "ClientAddress" a WHERE a."userId" = u."id" AND host(a."ip") ILIKE ${like}))`,
        ])}
        ORDER BY place LIMIT ${r.take ?? 100} OFFSET ${r.skip ?? 0})
      SELECT u."id", u."name", u."email", u."imageUrl", u."isTest", u."blockedAt", u."blockedWhy",
        COALESCE((SELECT (e."data"->>'signedUpAt')::timestamptz FROM "PlayEvent" e WHERE e."sourceId" = 'user:' || u."id"), u."createdAt") AS "signedUpAt",
        COALESCE(l.n, 0) AS logins, l.last AS "lastLoginAt", s."plan", s."status", s."currentStart", s."currentEnd",
        COALESCE((SELECT m."usedSeconds" FROM "MonthlyUsage" m WHERE m."userId" = u."id" AND m."periodStart" = ${start}), 0) AS "usedSeconds",
        COALESCE(page.n, 0) AS sessions, COALESCE(page.seconds, 0) AS "playedSeconds", page.last AS "lastPlayedAt",
        (SELECT count(*)::int FROM "TrialPass" t WHERE t."userId" = u."id") AS "trialPasses",
        (SELECT x."id" FROM "PlaySession" x WHERE x."userId" = u."id" AND x."status" IN ('starting', 'running') LIMIT 1) AS "playingNow",
        (SELECT d."name" FROM "Device" d WHERE d."userId" = u."id" ORDER BY d."lastSeenAt" DESC LIMIT 1) AS "device", a."ip", a."country",
        (SELECT count(*)::int FROM "PlayEvent" e WHERE e."userId" = u."id" AND ${Prisma.raw(SIGNALS)}) AS "signals"
      FROM page JOIN "User" u ON u."id" = page."id"
      LEFT JOIN "Subscription" s ON s."userId" = u."id"
      LEFT JOIN LATERAL (SELECT count(*)::int AS n, max(COALESCE((e."data"->>'signedInAt')::timestamptz, e."at")) AS last FROM "PlayEvent" e WHERE e."userId" = u."id" AND e."type" = 'auth.login') l ON true
      LEFT JOIN LATERAL (SELECT host(x."ip") AS "ip", x."country" FROM "ClientAddress" x WHERE x."userId" = u."id" ORDER BY x."lastAt" DESC LIMIT 1) a ON true
      ORDER BY page.place`;
    return rows.map(({ status, currentStart, currentEnd, usedSeconds, ...one }): Row & { id: string; email: string | null } => {
      const plan = one.plan && status ? activePlan({ plan: one.plan, status, currentEnd }) : null;
      const limitSeconds = plan ? PLANS[plan].hoursPerMonth * 3600 : 0;
      return { ...one, plan, planStatus: status, planFrom: currentStart, planUntil: currentEnd, month: { limitSeconds, usedSeconds, remainingSeconds: Math.max(0, limitSeconds - usedSeconds), resetsAt: end } };
    });
  }

  /** Everything we know about one player. */
  async player(id: string) {
    const [player] = await this.players({ user: id, take: 1 });
    if (!player) throw new NotFoundException('There is no such player');
    const uid = player.id;
    const [about, sessions, games, months, addresses, devices, stores, payments, invoices, trials, mails, events] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`SELECT u."phone", u."username", u."blockedBy", b."name" AS "blockedByName", s."cancelAtEnd", s."founding", s."pendingPlan", s."months", w."status" AS "waitlist", w."position" AS "waitlistPlace" FROM "User" u LEFT JOIN "User" b ON b."id" = u."blockedBy" LEFT JOIN "Subscription" s ON s."userId" = u."id" LEFT JOIN "WaitlistEntry" w ON w."userId" = u."id" WHERE u."id" = ${uid}`,
      this.sessions({ user: uid, take: 50 }),
      this.prisma.$queryRaw<Row[]>`
        SELECT x."gameSlug", g."title", g."poster", count(*)::int AS "sessions", COALESCE(round(sum(extract(epoch FROM COALESCE(x."playedUntil", x."lastSeenAt") - x."runningAt"))), 0)::int AS "playedSeconds", max(x."startedAt") AS "lastAt"
        FROM "PlaySession" x JOIN "Game" g ON g."slug" = x."gameSlug" WHERE x."userId" = ${uid} GROUP BY 1, 2, 3 ORDER BY 5 DESC, 6 DESC LIMIT 100`,
      this.prisma.$queryRaw<Row[]>`SELECT "month", "plan", "limitSeconds", "usedSeconds", "sessionCount" FROM "MonthlyUsage" WHERE "userId" = ${uid} ORDER BY "periodStart" DESC LIMIT 24`,
      this.addressesOf(Prisma.sql`a."userId" = ${uid}`),
      this.prisma.$queryRaw<Row[]>`SELECT "name", "kind", "userAgent", "createdAt", "lastSeenAt" FROM "Device" WHERE "userId" = ${uid} ORDER BY "lastSeenAt" DESC LIMIT 50`,
      this.prisma.$queryRaw<Row[]>`SELECT "launcher", "name", "linkedAt" FROM "StoreAccount" WHERE "userId" = ${uid} ORDER BY 1`,
      this.prisma.$queryRaw<Row[]>`SELECT "id", "amount", "currency", "status", "method", "createdAt" FROM "Payment" WHERE "userId" = ${uid} ORDER BY "createdAt" DESC LIMIT 100`,
      this.prisma.$queryRaw<Row[]>`SELECT "id", "number", "description", "total", "issuedAt", "validUntil" FROM "Invoice" WHERE "userId" = ${uid} ORDER BY "issuedAt" DESC LIMIT 100`,
      this.prisma.$queryRaw<Row[]>`SELECT "id", "status", "minutes", "usedSeconds", "purchasedAt", "expiresAt" FROM "TrialPass" WHERE "userId" = ${uid} ORDER BY "purchasedAt" DESC LIMIT 50`,
      this.prisma.$queryRaw<Row[]>`SELECT m."subject", m."status", m."attempts", m."lastError", m."createdAt", m."sentAt" FROM "MailLog" m WHERE m."to" = ${player.email ?? ''} ORDER BY m."createdAt" DESC LIMIT 50`,
      this.events({ user: uid, take: 200 }),
    ]);
    return { player: { ...player, ...about[0] }, sessions, games, months, addresses, devices, stores, payments, invoices, trials, mails, events };
  }

  private addressesOf(which: Prisma.Sql) {
    return this.prisma.$queryRaw<Row[]>`
      SELECT host(a."ip") AS "ip", max(a."country") AS "country", (array_agg(a."userAgent" ORDER BY a."lastAt" DESC) FILTER (WHERE a."userAgent" IS NOT NULL))[1] AS "userAgent", min(a."firstAt") AS "firstAt", max(a."lastAt") AS "lastAt",
        count(DISTINCT a."sessionId")::int AS "sessions", (SELECT count(DISTINCT o."userId")::int FROM "ClientAddress" o WHERE o."ip" = a."ip") AS "accounts"
      FROM "ClientAddress" a WHERE ${which} GROUP BY a."ip" ORDER BY max(a."lastAt") DESC LIMIT 100`;
  }

  /* ---------- the log ---------- */

  /** What happened, newest first. `type`: one (session.ended) or the start of several (tamper.). `signals`: only what somebody has to look at. */
  async events(r: Range & { user?: string; session?: string; type?: string; pc?: string; signals?: boolean; /** false = without what we ourselves have looked at */ looks?: boolean; /** older than this number */ before?: number }) {
    const like = r.q?.trim() && holding(r.q);
    const rows = await this.prisma.$queryRaw<(Row & { seq: bigint })[]>`
      SELECT e."seq", e."id", e."at", e."type", e."userId", u."name" AS "player", u."email", e."gameSlug", g."title" AS "game", e."regionId", e."queueEntryId", e."sessionId", e."trialPassId", e."rigName" AS "pc", e."reason", e."data", b."name" AS "by",
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('ip', host(a."ip"), 'country', a."country", 'times', a."times") ORDER BY a."times" DESC), '[]') FROM "ClientAddress" a WHERE a."eventId" = e."id" OR (a."sessionId" = e."sessionId" AND a."via" = 'session' AND ${Prisma.raw(SIGNALS)})) AS "from"
      FROM "PlayEvent" e LEFT JOIN "User" u ON u."id" = e."userId" LEFT JOIN "Game" g ON g."slug" = e."gameSlug" LEFT JOIN "User" b ON b."id" = e."data"->>'by'
      WHERE ${and([
        r.user && Prisma.sql`(${r.user} IN (e."userId", u."email"))`,
        r.session && Prisma.sql`e."sessionId" = ${r.session}`,
        r.pc && Prisma.sql`e."rigName" = ${r.pc}`,
        r.type && Prisma.sql`starts_with(e."type", ${r.type})`,
        r.signals && Prisma.raw(SIGNALS),
        r.looks === false && Prisma.sql`e."type" <> 'admin.viewed'`,
        !!r.before && Prisma.sql`e."seq" < ${r.before}`,
        r.from && Prisma.sql`e."at" >= ${new Date(r.from)}`,
        r.to && Prisma.sql`e."at" < ${new Date(r.to)}`,
        like && Prisma.sql`(u."name" ILIKE ${like} OR u."email" ILIKE ${like} OR g."title" ILIKE ${like} OR e."rigName" ILIKE ${like} OR e."type" ILIKE ${like} OR e."reason" ILIKE ${like})`,
      ])}
      ORDER BY e."seq" DESC LIMIT ${r.take ?? 200}`;
    return countedUp(this.prisma, rows.map((e) => ({ ...e, seq: Number(e.seq), type: String(e.type), sessionId: e.sessionId as string | null, data: e.data })));
  }

  /* ---------- PCs and cards ---------- */

  /** Every PC: where it is, who has it, how hard it works right now. And every graphics card with what is on it. */
  async pcs() {
    const pcs = await this.prisma.$queryRaw<(Row & { name: string; size: string; server: string | null; card: string | null })[]>`
      SELECT r."name", r."tier"::text AS "size", r."node" AS "server", r."card", r."status"::text AS "status", r."statusAt", r."outSince", r."outWhy", b."name" AS "outBy", r."note", r."failures", r."retryAt", r."seenAt", r."bootedAt", r."hostVersion" AS "engine",
        s."id" AS "sessionId", s."userId", u."name" AS "player", g."title" AS "game", s."startedAt", s."runningAt",
        COALESCE(t.today, 0) AS "sessionsToday", COALESCE(t.n, 0) AS "sessions", COALESCE(t.seconds, 0) AS "playedSeconds", t.last AS "lastUsedAt", COALESCE(t.bad, 0) AS "withoutPicture"
      FROM "Rig" r LEFT JOIN "PlaySession" s ON s."id" = r."sessionId" LEFT JOIN "User" u ON u."id" = s."userId" LEFT JOIN "Game" g ON g."slug" = s."gameSlug" LEFT JOIN "User" b ON b."id" = r."outBy"
      LEFT JOIN (
        SELECT "vmName", count(*)::int AS n, count(*) FILTER (WHERE "startedAt" >= ${today})::int AS today, count(*) FILTER (WHERE "connectedAt" IS NULL AND "status" IN ('ended', 'failed'))::int AS bad, max("startedAt") AS last,
          round(sum(extract(epoch FROM COALESCE("playedUntil", "lastSeenAt") - "runningAt")))::int AS seconds
        FROM "PlaySession" WHERE "startedAt" > now() - interval '30 days' AND "vmName" IS NOT NULL GROUP BY 1) t ON t."vmName" = r."name"
      ORDER BY r."node" NULLS LAST, r."card", r."name"`;
    const { servers, cpu } = await this.load.everything(pcs.map((p) => p.name));
    const loads = loadOf(servers);
    const known = new Map(pcs.map((p) => [p.name, p]));
    const cards = servers.flatMap((s) => {
      const on = (s.pcs ?? []).filter((p) => p.vm);
      const server = on.map((p) => known.get(p.vm!)?.server).find(Boolean) ?? null;
      return (s.cards ?? []).map((c) => {
        const here = on.filter((p) => String(p.card) === String(c.card));
        // PCs on this card that the backend doesn't know: our own test PCs
        return { server, card: String(c.card), use: c.use ?? null, temperature: c.temperature ?? null, watts: c.watts ?? null, memoryMiB: here.reduce((n, p) => n + (p.memoryMiB ?? 0), 0), pcs: here.length, others: here.filter((p) => !known.has(p.vm!)).map((p) => p.vm!) };
      });
    });
    return {
      at: new Date().toISOString(),
      measured: servers.length > 0,
      cards: cards.sort((a, b) => `${a.server} ${a.card}`.localeCompare(`${b.server} ${b.card}`, 'en', { numeric: true })),
      pcs: pcs.map((p) => {
        const l = loads.get(p.name), cores = cpu.get(p.name);
        return { ...p, load: l ? { gpu: l.gpu, encoder: l.encoder, gpuMemMiB: l.gpuMem, gpuTempC: l.gpuTemp, cpu: cores === undefined ? null : Math.min(100, Math.round((cores / (CPUS[p.size] ?? 8)) * 1000) / 10) } : null };
      }),
    };
  }

  /* ---------- games ---------- */

  /** Every game that is installed or was ever played: how often, by how many, how long, and what went wrong. */
  async games() {
    const [games, library] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`
        SELECT g."slug", g."title", g."poster", g."requiredPlan", g."installed", i.launchers, i.bytes::float8 AS "bytes", COALESCE(i.ready, false) AS "ready", i.problem,
          COALESCE(p.n, 0) AS "sessions", COALESCE(p.players, 0) AS "players", COALESCE(p.seconds, 0) AS "playedSeconds", COALESCE(p.month, 0) AS "sessions30", p.last AS "lastPlayedAt", COALESCE(p.now, 0) AS "playingNow", COALESCE(p.unplayed, 0) AS "notPlayed", p.fps AS "fpsAverage",
          COALESCE(r.n, 0) AS "refused"
        FROM "Game" g
        LEFT JOIN (SELECT "gameSlug", array_agg(DISTINCT "launcher"::text) AS launchers, sum("sizeBytes") AS bytes, bool_or("status" = 'ready') AS ready, max("problem") FILTER (WHERE "status" <> 'ready') AS problem FROM "GameInstall" WHERE "kind" IN ('game', 'demo') AND "status" <> 'missing' GROUP BY 1) i ON i."gameSlug" = g."slug"
        LEFT JOIN (
          SELECT s."gameSlug", count(*)::int AS n, count(DISTINCT s."userId")::int AS players, count(*) FILTER (WHERE s."startedAt" > now() - interval '30 days')::int AS month, max(s."startedAt") AS last, count(*) FILTER (WHERE s."status" IN ('starting', 'running'))::int AS now,
            count(*) FILTER (WHERE s."runningAt" IS NULL AND s."status" IN ('ended', 'failed'))::int AS unplayed, round(sum(extract(epoch FROM COALESCE(s."playedUntil", s."lastSeenAt") - s."runningAt")))::int AS seconds, avg(q."fpsAverage")::float8 AS fps
          FROM "PlaySession" s LEFT JOIN "SessionQuality" q ON q."sessionId" = s."id" GROUP BY 1) p ON p."gameSlug" = g."slug"
        LEFT JOIN (SELECT "gameSlug", count(*)::int AS n FROM "PlayEvent" WHERE "type" = 'ownership.refused' GROUP BY 1) r ON r."gameSlug" = g."slug"
        WHERE i."gameSlug" IS NOT NULL OR p.n > 0 ORDER BY COALESCE(p.seconds, 0) DESC, COALESCE(p.n, 0) DESC, g."title"`,
      this.inventory.overview(),
    ]);
    return { games, review: library.review, broken: library.broken, volumes: library.volumes.map(({ mounts, ...v }) => ({ ...v, pcs: mounts.length })), lastScan: library.reports[0] ?? null };
  }

  /* ---------- money ---------- */

  /** Plans, what came in month by month, the last payments and invoices, and whether Razorpay's books and ours agree. */
  async money() {
    const [held, months, payments, invoices, trials, waitlist, [check]] = await Promise.all([
      this.prisma.$queryRaw<(Row & { plan: PlanId; status: string; currentEnd: Date | null })[]>`
        SELECT s."userId", u."name" AS "player", u."email", s."plan", s."status", s."months", s."currentStart", s."currentEnd", s."cancelAtEnd", s."founding", s."pendingPlan", s."createdAt" FROM "Subscription" s JOIN "User" u ON u."id" = s."userId" ORDER BY s."createdAt" DESC LIMIT 2000`,
      this.prisma.$queryRaw<Row[]>`
        SELECT to_char("issuedAt" AT TIME ZONE ${INDIA}, 'YYYY-MM') AS "month", count(*)::int AS "invoices", sum("total")::float8 AS "total", sum("taxable")::float8 AS "taxable", sum("gst")::float8 AS "gst", count(*) FILTER (WHERE "plan" = 'trial')::int AS "trials" FROM "Invoice" GROUP BY 1 ORDER BY 1 DESC LIMIT 24`,
      this.prisma.$queryRaw<Row[]>`SELECT p."id", p."userId", u."name" AS "player", u."email", p."amount", p."currency", p."status", p."method", p."createdAt" FROM "Payment" p LEFT JOIN "User" u ON u."id" = p."userId" ORDER BY p."createdAt" DESC LIMIT 200`,
      this.prisma.$queryRaw<Row[]>`SELECT i."id", i."number", i."userId", COALESCE(u."name", i."billedName") AS "player", COALESCE(u."email", i."billedEmail") AS "email", i."plan", i."description", i."total", i."gst", i."paymentMethod", i."issuedAt", i."validUntil" FROM "Invoice" i LEFT JOIN "User" u ON u."id" = i."userId" ORDER BY i."issuedAt" DESC LIMIT 200`,
      this.prisma.$queryRaw<Row[]>`SELECT "status", count(*)::int AS "n" FROM "TrialPass" GROUP BY 1`,
      this.prisma.$queryRaw<Row[]>`SELECT "status", count(*)::int AS "n" FROM "WaitlistEntry" GROUP BY 1`,
      this.prisma.$queryRaw<Row[]>`SELECT "okAt", "checked", "repaired", "open", "detail", "lastError" FROM "ServiceCheck" WHERE "service" = 'razorpay'`,
    ]);
    const plans = held.map((h) => ({ ...h, active: !!activePlan(h) }));
    const active = plans.filter((p) => p.active);
    const soon = Date.now() + 30 * 86_400_000;
    return {
      active: active.length,
      byPlan: [...new Set(active.map((p) => p.plan))].map((plan) => ({ plan, name: PLANS[plan].name, n: active.filter((p) => p.plan === plan).length })),
      endingSoon: active.filter((p) => p.currentEnd && p.currentEnd.getTime() < soon).length,
      prices: PRICES,
      plans: plans.slice(0, 500),
      months, payments, invoices, trials, waitlist, check: check ?? null,
    };
  }

  /* ---------- waitlist and mail ---------- */

  waitlist() {
    return this.prisma.$queryRaw<Row[]>`
      SELECT w."id", w."position", w."userId", COALESCE(u."name", '') AS "player", COALESCE(u."email", w."email") AS "email", w."plan", w."months", w."status", w."amount", w."paymentId", w."failReason", w."approvedAt", w."createdAt"
      FROM "WaitlistEntry" w JOIN "User" u ON u."id" = w."userId" ORDER BY w."position" LIMIT 2000`;
  }

  /** What went out, to whom, and whether it was delivered. Never what was written in it. */
  async mails(r: Range) {
    const like = r.q?.trim() && holding(r.q);
    const [mails, counts, [check]] = await Promise.all([
      this.prisma.$queryRaw<Row[]>`
        SELECT m."key", m."to", m."subject", m."status", m."attempts", m."lastError", m."createdAt", m."sentAt", m."nextAttemptAt" FROM "MailLog" m
        WHERE ${and([like && Prisma.sql`(m."to" ILIKE ${like} OR m."subject" ILIKE ${like})`])} ORDER BY m."createdAt" DESC LIMIT ${r.take ?? 200}`,
      this.prisma.$queryRaw<Row[]>`SELECT "status", count(*)::int AS "n" FROM "MailLog" GROUP BY 1`,
      this.prisma.$queryRaw<Row[]>`SELECT "okAt", "checked", "open", "detail", "lastError" FROM "ServiceCheck" WHERE "service" = 'mail'`,
    ]);
    return { mails, counts, check: check ?? null, from: this.config.get<string>('MAIL_FROM') ?? null };
  }
}
