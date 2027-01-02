import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import { PcLoadService } from '../infra/pc-load.service';
import { RigsService } from '../infra/rigs.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ControlService } from './control.service';
import { END_REASONS } from '../sessions/play.rules';
import { ReportsService } from './reports.service';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)("the team's console on PostgreSQL", () => {
  let db: PrismaClient, prisma: PrismaService, rigs: RigsService, control: ControlService, reports: ReportsService;
  const run = `c${Date.now()}`, me = `${run}-admin`, ann = `${run}-ann`, ben = `${run}-ben`, session = `${run}-s1`;
  const endByTeam = vi.fn(async (_id: string) => true), leave = vi.fn(async () => {});
  const pc = (name: string) => `${run}-${name}`;
  const status = async (name: string) => (await db.rig.findUniqueOrThrow({ where: { name: pc(name) } })).status;
  const acted = () => db.playEvent.findMany({ where: { type: 'admin.acted', data: { path: ['by'], equals: me } }, orderBy: { seq: 'asc' } });

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }), omit: { user: { blockedWhy: true, blockedBy: true } } }) as never;
    prisma = db as PrismaService;
    await db.region.upsert({ where: { id: 'mumbai' }, create: { id: 'mumbai', name: 'Mumbai', country: 'IN' } as never, update: {} });
    await db.game.upsert({ where: { slug: 'live-game' }, create: { slug: 'live-game', title: 'A Game' } as never, update: {} });
    for (const [id, name] of [[me, 'Ada Admin'], [ann, 'Ann 50%'], [ben, 'Ben']]) await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "email", "name", "updatedAt") VALUES ('${id}', '${id}@test.invalid', '${name}', now())`);
    for (const n of ['one', 'two', 'three']) await db.$executeRawUnsafe(`INSERT INTO "Rig" ("name", "regionId", "tier", "provider", "status", "node", "card", "seenAt", "updatedAt") VALUES ('${pc(n)}', 'mumbai', 'standard', 'managed', 'free', '10.0.0.1', '0', now(), now())`);
    await db.$executeRawUnsafe(`INSERT INTO "PlaySession" ("id", "userId", "gameSlug", "regionId", "plan", "status", "vmName", "vmNode", "vmCard", "startedAt", "bootAt", "rigReadyAt", "connectedAt", "runningAt", "lastSeenAt", "updatedAt")
      VALUES ('${session}', '${ann}', 'live-game', 'mumbai', 'standard', 'running', '${pc('one')}', '10.0.0.1', '0', now() - interval '30 minutes', now() - interval '30 minutes', now() - interval '30 minutes', now() - interval '29 minutes', now() - interval '20 minutes', now(), now())`);
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'in_use', "sessionId" = '${session}' WHERE "name" = '${pc('one')}'`);
    await db.$executeRawUnsafe(`INSERT INTO "ClientAddress" ("id", "via", "userId", "sessionId", "ip", "country", "userAgent") VALUES ('${run}-a1', 'session', '${ann}', '${session}', '203.0.113.7', 'IN', 'Firefox')`);
    await db.$executeRawUnsafe(`INSERT INTO "StreamSample" ("sessionId", "at", "seconds", "fps", "targetFps", "width", "height", "bitrateKbps", "lossPercent", "pingMs") SELECT '${session}', now() - n * interval '10 seconds', 10, 50 + n % 10, 60, 1920, 1080, 14000, 0.1, 33 FROM generate_series(1, 1000) n`);
    await db.$executeRawUnsafe(`INSERT INTO "HostSample" ("sessionId", "at", "vmName", "gpuPercent", "cpuPercent") SELECT '${session}', now() - n * interval '10 seconds', '${pc('one')}', 70, 20 FROM generate_series(1, 100) n`);
    const quiet = { activity: { inc() {} }, events: { inc() {} }, tamper: { inc() {} } } as never, none = { get: () => undefined } as never;
    const events = new ActivityLog(prisma, none, quiet);
    rigs = new RigsService(prisma, { enabled: false } as never, { directUrl: () => null } as never, { get: (k: string) => (k === 'RIG_SOURCE' ? 'stream-manager' : undefined) } as never);
    control = new ControlService(prisma, events, { endByTeam } as never, { leave } as never, rigs);
    const load = new PcLoadService(prisma, none);
    vi.spyOn(load, 'everything').mockResolvedValue({ servers: [{ cards: [{ card: '0', use: 61, temperature: 55, watts: 210 }], pcs: [{ vm: pc('one'), card: '0', use: 58, encoder: 9, memoryMiB: 5000 }, { vm: 'somebody-elses-pc', card: '0', use: 3, memoryMiB: 1000 }] }], cpu: new Map([[pc('one'), 2]]) });
    reports = new ReportsService(prisma, load, { overview: async () => ({ volumes: [], reports: [], review: [], broken: [] }) } as never, none);
  });
  afterAll(async () => {
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "sessionId" = NULL, "status" = 'free', "outSince" = NULL WHERE "name" LIKE '${run}%'`);
    await db.$executeRawUnsafe(`DELETE FROM "Rig" WHERE "name" LIKE '${run}%'`);
    await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" LIKE '${run}%'`);
    await db?.$disconnect();
  });

  const named = (...names: string[]) => rigs.take(names.map((n) => ({ name: pc(n), tier: 'standard' as const, ready: true, ip: '10.244.0.9', node: '10.0.0.1', card: '0' })), 'mumbai');

  it('a PC out of service is never free, whoever says so, and comes back when it is named again', async () => {
    await control.pcOut(me, pc('two'), 'The picture stutters');
    expect(await status('two')).toBe('offline');
    expect((await named('two', 'three')).freed).toEqual([]);
    expect([await status('two'), await status('three')]).toEqual(['offline', 'free']);
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'free' WHERE "name" = '${pc('two')}'`);
    expect(await status('two')).toBe('offline');
    await control.pcBack(me, pc('two'));
    expect((await named('two')).freed).toEqual(['mumbai']);
    expect(await status('two')).toBe('free');
  });

  it('whoever plays on it plays on, and it rests afterwards', async () => {
    await control.pcOut(me, pc('one'), 'After this session');
    expect(await status('one')).toBe('in_use');
    await db.$transaction(async (tx) => void (await rigs.release(tx, session)));
    expect(await status('one')).toBe('releasing');
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'free' WHERE "name" = '${pc('one')}' AND "status" = 'releasing'`); // what happens when it is clean
    expect(await status('one')).toBe('offline');
    await control.pcBack(me, pc('one'));
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'in_use', "sessionId" = '${session}' WHERE "name" = '${pc('one')}'`);
    await expect(control.pcOut(me, 'no-such-pc', 'Nothing there')).rejects.toMatchObject({ status: 404 });
  });

  it('a blocked player loses the session and the place in line, and nobody but the team learns why', async () => {
    expect(await control.block(me, ann, 'Payment was taken back')).toEqual({ blocked: true, ended: 1 });
    expect(endByTeam).toHaveBeenCalledWith(session);
    const u = (await db.user.findUniqueOrThrow({ where: { id: ann } })) as unknown as Record<string, unknown>;
    expect(u.blockedAt).toBeInstanceOf(Date);
    expect(Object.keys(u)).not.toEqual(expect.arrayContaining(['blockedWhy'])); // not in any answer that doesn't ask for it by name
    expect((await reports.player(ann)).player).toMatchObject({ blockedWhy: 'Payment was taken back', blockedByName: 'Ada Admin' });
    expect(await control.unblock(me, ann)).toEqual({ blocked: false });
    expect((await db.user.findUniqueOrThrow({ where: { id: ann } })).blockedAt).toBeNull();
    await expect(control.block(me, 'nobody', 'No such person')).rejects.toMatchObject({ status: 404 });
  });

  it('nobody of our own team can be blocked', async () => {
    vi.stubEnv('ADMIN_USER_IDS', `x, ${me}`);
    await expect(control.block(me, me, 'Locked myself out')).rejects.toMatchObject({ status: 400 });
    vi.unstubAllEnvs();
  });

  it('the database takes every reason the code knows for the end of a session', async () => {
    const [{ rule }] = await db.$queryRaw<{ rule: string }[]>`SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conname = 'PlaySession_endReason'`;
    for (const r of END_REASONS) expect(rule).toContain(`'${r}'`);
  });

  it('whatever was done is in the log with who and why, also when it then fails', async () => {
    endByTeam.mockRejectedValueOnce(new Error('database gone'));
    await expect(control.endSession(me, session, 'Nobody there any more')).rejects.toThrow('database gone');
    await expect(control.endSession(me, 'no-such-session', 'Nothing there')).rejects.toMatchObject({ status: 404 });
    expect((await acted()).map((e) => [e.reason, (e.data as { why: string | null }).why, e.userId, e.rigName])).toEqual([
      ['pc.out', 'The picture stutters', null, pc('two')], ['pc.back', null, null, pc('two')], ['pc.out', 'After this session', null, pc('one')], ['pc.back', null, null, pc('one')],
      ['player.block', 'Payment was taken back', ann, null], ['player.unblock', null, ann, null], ['session.end', 'Nobody there any more', ann, pc('one')],
    ]);
  });

  it('finds sessions and players by what somebody types, with their letters taken as they are', async () => {
    const ids = async (q: string) => (await reports.sessions({ q, user: ann })).map((s) => s.id);
    expect(await ids('50%')).toEqual([session]);
    expect(await ids('5_%')).toEqual([]);
    expect(await ids('203.0.113')).toEqual([session]);
    expect(await ids(session)).toEqual([session]);
    expect((await reports.players({ q: `${run}-`, take: 10 })).map((p) => p.id).sort()).toEqual([me, ann, ben].sort());
    const [one] = await reports.players({ q: '203.0.113.7', by: 'hours' });
    expect(one).toMatchObject({ id: ann, ip: '203.0.113.7', country: 'IN', playingNow: session, plan: null });
  });

  it('shows one session from beginning to end, with curves of a size a screen can draw', async () => {
    const s = await reports.session(session);
    expect(s.session).toMatchObject({ player: 'Ann 50%', game: 'A Game', machine: pc('one'), ip: '203.0.113.7' });
    expect(s.stream.length).toBeGreaterThan(200);
    expect(s.stream.length).toBeLessThanOrEqual(242);
    expect(s.stream[5].fps).toBeGreaterThan(50);
    expect(s.pc[0]).toMatchObject({ gpu: 70, cpu: 20 });
    expect(s.addresses).toMatchObject([{ ip: '203.0.113.7', sessions: 1, accounts: 1 }]);
    expect(s.events.map((e) => e.type)).toContain('admin.acted');
    await expect(reports.session('nothing')).rejects.toMatchObject({ status: 404 });
  });

  it('shows every PC with its player and its load, and what on a card is not ours', async () => {
    const all = await reports.pcs();
    expect(all.pcs.find((p) => p.name === pc('one'))).toMatchObject({ player: 'Ann 50%', game: 'A Game', load: { gpu: 58, encoder: 9, gpuMemMiB: 5000, cpu: 25 }, sessions: 1 });
    expect(all.pcs.find((p) => p.name === pc('two'))).toMatchObject({ load: null, sessions: 0, outSince: null });
    expect(all.cards).toEqual([{ server: '10.0.0.1', card: '0', use: 61, temperature: 55, watts: 210, memoryMiB: 6000, pcs: 2, others: ['somebody-elses-pc'] }]);
  });

  it('every other report answers, and can be sent', async () => {
    const all = await Promise.all([reports.games(), reports.money(), reports.waitlist(), reports.mails({ q: 'nobody' }), reports.events({ q: 'ann 50%', take: 5 }), reports.events({ signals: true, take: 5, before: 1_000_000_000 }), reports.player(ben), reports.players({ plan: 'yes', by: 'played' }), reports.players({ plan: 'no', take: 1, skip: 1 })]);
    (BigInt.prototype as unknown as { toJSON: () => number }).toJSON = function (this: bigint) { return Number(this); };
    for (const a of all) expect(() => JSON.stringify(a)).not.toThrow();
    expect(all[0].games.find((g) => g.slug === 'live-game')).toMatchObject({ sessions: expect.any(Number), playingNow: expect.any(Number) });
  });
});
