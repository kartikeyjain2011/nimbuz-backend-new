import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import { liveNow } from '../console/live';
import { ReportsService } from '../console/reports.service';
import type { PrismaService } from '../prisma/prisma.service';
import { AttemptsNote, LINES } from './attempts';
import { LaunchService } from './launch.service';
import type { LaunchFacts } from './launch.rules';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('what a player tries on a PC, on PostgreSQL', () => {
  let db: PrismaClient, prisma: PrismaService, launches: LaunchService, second: LaunchService, reports: ReportsService, n = 0;
  const run = `t${Date.now()}`, vm = `${run}-pc`, volume = `${run}-disk`, slug = `${run}-game`, install = `${run}-install`;
  let player: string, session: string, launch: string;
  const service = () => new LaunchService(prisma, new ActivityLog(prisma, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} }, tamper: { inc() {} } } as never));

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }), omit: { user: { blockedWhy: true, blockedBy: true } } }) as never;
    prisma = db as PrismaService;
    [launches, second] = [service(), service()]; // two API processes
    reports = new ReportsService(prisma, {} as never, {} as never, { get: () => undefined } as never);
    await db.region.upsert({ where: { id: 'mumbai' }, create: { id: 'mumbai', name: 'Mumbai', country: 'IN' } as never, update: {} });
    await db.game.create({ data: { slug, title: 'A Plague Tale' } });
    await db.$executeRawUnsafe(`INSERT INTO "GameVolume" ("id", "updatedAt") VALUES ('${volume}', now())`).catch(async () => void (await db.gameVolume.create({ data: { id: volume } as never })));
    await db.gameInstall.create({ data: { id: install, volumeId: volume, gameSlug: slug, launcher: 'epic', productId: run, namespace: 'ns', appName: 'app', title: 'A Plague Tale', path: 'EpicGames\\APlagueTale', program: 'EpicGames\\APlagueTale\\game.exe', status: 'ready', kind: 'game', launchLink: `com.epicgames.launcher://apps/ns%3A${run}%3Aapp?action=launch&silent=true` } as never });
  });
  const tidy = () => db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" LIKE '${run}%'`);
  afterAll(async () => {
    if (!db) return;
    await tidy();
    await db.gameInstall.deleteMany({ where: { volumeId: volume } });
    await db.gameVolume.deleteMany({ where: { id: volume } });
    await db.game.deleteMany({ where: { slug } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    await tidy();
    [player, session] = [`${run}-p${++n}`, `${run}-s${n}`];
    await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "name", "updatedAt") VALUES ('${player}', 'Pat', now())`);
    const now = new Date();
    await db.playSession.create({ data: { id: session, userId: player, gameSlug: slug, regionId: 'mumbai', plan: 'standard', status: 'running', vmName: vm, startedAt: now, bootAt: now, rigReadyAt: now, connectedAt: now, lastSeenAt: now, launch: { create: { installId: install, rigName: vm } } } });
    await db.$executeRawUnsafe(`INSERT INTO "ClientAddress" ("via", "userId", "sessionId", "ip", "country") VALUES ('session', '${player}', '${session}', '203.0.113.7', 'IN')`);
    launch = (await launches.sync(vm, null)).order!.id;
  });

  type Said = { program: string; place: string; times?: number; by?: string; signed?: boolean };
  const facts = (list: Said[], f: Partial<LaunchFacts> = {}): LaunchFacts => ({ id: launch, attempt: 1, launcherUp: true, signedIn: false, refused: { list: list.map((x) => ({ times: 1, ...x })), more: 0 }, ...f });
  const says = (list: Said[], f: Partial<LaunchFacts> = {}) => launches.sync(vm, facts(list, f));
  const lines = async () => (await db.playEvent.findMany({ where: { sessionId: session, OR: [{ type: { endsWith: 'program_refused' } }, { type: { startsWith: 'tamper.' } }] }, orderBy: { seq: 'asc' } })) as { type: string; reason: string | null; userId: string; rigName: string; gameSlug: string; regionId: string; data: Record<string, unknown> }[];
  const taskmgr = { program: 'Taskmgr.exe', place: 'system', by: 'steam.exe', signed: true };

  it('once: one line, with the player, the session, the PC and the game', async () => {
    expect(await says([taskmgr])).toMatchObject({ watch: launch });
    expect(await lines()).toMatchObject([{ type: 'tamper.program_refused', userId: player, rigName: vm, gameSlug: slug, regionId: 'mumbai', data: { program: 'taskmgr.exe', place: 'system', times: 1, startedBy: 'steam.exe', signed: true, attempt: 1, asked: 'A Plague Tale', launcher: 'epic' } }]);
  });

  it('ten times: still one line, and the team sees the number go up', async () => {
    for (const times of [1, 4, 4, 10]) await says([{ ...taskmgr, times }]);
    await says([{ ...taskmgr, times: 7 }]); // an older answer that comes late
    expect(await lines()).toHaveLength(1);
    const [e] = (await reports.events({ session, signals: true })) as unknown as { data: Record<string, unknown>; from: unknown }[];
    expect(e.data).toMatchObject({ program: 'taskmgr.exe', times: 10, why: 'taskmgr.exe, from Windows, 10 times' });
    expect(e.from).toEqual([{ ip: '203.0.113.7', country: 'IN', times: 1 }]); // from where they play
    const own = (await reports.session(session)) as unknown as { events: { type: string; data: { why?: string } }[] };
    expect(own.events.find((x) => x.type === 'tamper.program_refused')!.data.why).toBe('taskmgr.exe, from Windows, 10 times');
    const live = (await liveNow(prisma)) as unknown as { signals: { sessionId: string; data: { times: number } }[]; players: { id: string; signals: number }[] };
    expect(live.signals.find((s) => s.sessionId === session)!.data.times).toBe(10);
    expect(live.players.find((p) => p.id === session)!.signals).toBe(1);
  });

  it('what may be the store or the game itself is an ordinary event, and what always happens is none', async () => {
    await says([{ program: 'rundll32.exe', place: 'system', times: 9 }, { program: 'cmd.exe', place: 'system', by: 'eadesktop.exe', times: 2 }, { program: 'regedit.exe', place: 'system' }]);
    expect((await lines()).map((l) => [l.type, l.data.program])).toEqual([['rig.program_refused', 'cmd.exe'], ['rig.program_refused', 'regedit.exe']]);
    expect(await reports.events({ session, signals: true })).toEqual([]); // nothing for the security page
    expect(await reports.events({ session, type: 'rig.' })).toMatchObject([{ data: { why: 'regedit.exe, from Windows' } }, { data: { why: 'cmd.exe, from Windows, 2 times' } }]);
  });

  it('nobody can flood the log, and the serious ones keep their room', async () => {
    const own = (i: number) => ({ program: `own${i}.exe`, place: 'appdata' });
    await says(Array.from({ length: 30 }, (_, i) => own(i)));
    await launches.sync(vm, { ...facts([]), refused: { list: [...Array.from({ length: 40 }, (_, i) => ({ ...own(i), times: 3 })), { ...taskmgr, times: 1 }, ...Array.from({ length: 30 }, (_, i) => ({ program: `mine${i}.exe`, place: 'user', times: 1 }))], more: 500 } });
    const all = await lines(), of = (type: string) => all.filter((l) => l.type === type);
    expect([of('rig.program_refused').length, of('tamper.program_refused').length]).toEqual([LINES.rig + 1, LINES.tamper + 1]);
    expect(of('tamper.program_refused')[0].data.program).toBe('taskmgr.exe');
    const rest = await db.refusedProgram.findMany({ where: { sessionId: session, place: 'many' }, orderBy: { program: 'asc' } });
    expect(rest.map((r) => [r.program, r.times])).toEqual([['other forbidden tools', 21], ['other programs', 30 * 3 + 500]]);
  });

  it('a session that ends a moment later: what the PC says while it closes still gets its line, with the right session', async () => {
    await db.playSession.update({ where: { id: session }, data: { status: 'ended', endedAt: new Date(), endReason: 'user' } });
    expect((await launches.sync(vm, null)).order).toEqual({ do: 'close', id: launch });
    await says([taskmgr], { launcherUp: undefined, signedIn: undefined, cleaned: true });
    expect(await lines()).toMatchObject([{ type: 'tamper.program_refused', userId: player, data: { times: 1 } }]);
    expect((await db.gameLaunch.findUniqueOrThrow({ where: { id: launch } })).cleanedAt).not.toBeNull();
    // the same answer once more, after the API had forgotten it
    await second.sync(vm, facts([taskmgr], { cleaned: true }));
    expect(await lines()).toHaveLength(1);
  });

  it('two API processes that hear of it at the same moment write it down once', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? launches : second).sync(vm, facts([{ ...taskmgr, times: i + 1 }, { program: 'cmd.exe', place: 'system', times: i + 1 }]))));
    expect((await lines()).map((l) => l.data.program).sort()).toEqual(['cmd.exe', 'taskmgr.exe']);
    expect(await db.refusedProgram.findMany({ where: { sessionId: session }, select: { times: true } })).toEqual([{ times: 12 }, { times: 12 }]);
  });

  it('nonsense from the PC or a fault of ours never touches the session', async () => {
    for (const refused of ['x', { list: 5 }, { list: [null, {}, { program: '\u0000', place: 'user', times: 1 }] }]) expect(await launches.sync(vm, facts([], { refused }))).toEqual({ order: null, watch: launch });
    expect((await db.gameLaunch.findUniqueOrThrow({ where: { id: launch } })).state).toBe('sign_in');
    const broken = service(), fault = vi.spyOn(broken['attempts'] as unknown as { write: () => Promise<void> }, 'write').mockRejectedValue(new Error('the table is gone'));
    expect(await broken.sync(vm, facts([taskmgr], { signedIn: true }))).toEqual({ order: null, watch: launch });
    expect((await db.gameLaunch.findUniqueOrThrow({ where: { id: launch } })).state).toBe('starting');
    expect(await lines()).toEqual([]);
    fault.mockRestore();
    await broken.sync(vm, facts([taskmgr], { signedIn: true })); // and it is said again with the next answer
    expect(await lines()).toHaveLength(1);
  });

  it('a PC can only speak about its own session', async () => {
    await new AttemptsNote(prisma, new ActivityLog(prisma, { get: () => undefined } as never, {} as never)).note('some-other-pc', facts([taskmgr]));
    expect(await lines()).toEqual([]);
  });

  it('a stream program that was changed and a clock that jumps: once per session each', async () => {
    const ahead = (s: number) => ({ seconds: s, now: Date.now() + s * 1000 }), f = { streamChanged: { from: '36814f653603f185', to: 'aaaa4f653603f185' }, clockJump: ahead(7200) };
    await says([], f);
    await says([], { ...f, clockJump: ahead(7300) });
    await second.sync(vm, facts([], f));
    expect(await lines()).toMatchObject([
      { type: 'tamper.machine_changed', reason: 'stream_program', userId: player, data: { from: '36814f653603f185', to: 'aaaa4f653603f185' } },
      { type: 'tamper.clock_jump', userId: player, data: { seconds: 7200, backwards: false, skewed: true, reportedAt: new Date(f.clockJump.now).toISOString() } },
    ]);
  });

  it('goes with the account', async () => {
    await says([taskmgr]);
    await db.user.delete({ where: { id: player } });
    expect(await db.refusedProgram.count({ where: { sessionId: session } })).toBe(0);
  });
});
