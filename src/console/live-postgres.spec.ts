import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PcLoadService } from '../infra/pc-load.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ActivityLog } from '../activity/activity-log.service';
import { ClientAddresses } from '../activity/client-addresses';
import { liveNow } from './live';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('who plays what, from where, how hard the PC works, on PostgreSQL', () => {
  let db: PrismaClient, prisma: PrismaService, log: ActivityLog, addresses: ClientAddresses, servers: Server, load: PcLoadService;
  let answer: object = {}, asked = 0;
  const reason = `false-${Date.now()}`; // events can't be deleted, so each run has its own
  const from = (ip: string, more = {}) => ({ ip, country: 'IN', userAgent: 'Firefox', ...more });

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    prisma = db as PrismaService;
    for (const t of ['ClientAddress', 'PlaySession', 'Rig', 'TrafficPeriod']) await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
    await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" LIKE 'live-%'`);
    await db.region.upsert({ where: { id: 'mumbai' }, create: { id: 'mumbai', name: 'Mumbai', country: 'IN' } as never, update: {} });
    await db.game.upsert({ where: { slug: 'live-game' }, create: { slug: 'live-game', title: 'A Game' } as never, update: {} });
    for (const u of ['live-a', 'live-b']) await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "email", "name", "updatedAt") VALUES ('${u}', '${u}@test.invalid', 'Player ${u}', now())`);
    for (const [n, size, server, card] of [['pc-standard-1', 'standard', '10.0.0.1', '0'], ['pc-performance-1', 'performance', '10.0.0.2', '3'], ['pc-standard-2', 'standard', '10.0.0.1', '1']])
      await db.$executeRawUnsafe(`INSERT INTO "Rig" ("name", "regionId", "tier", "provider", "status", "node", "card", "updatedAt") VALUES ('${n}', 'mumbai', '${size}', 'managed', 'free', '${server}', '${card}', now())`);
    await db.$executeRawUnsafe(`INSERT INTO "PlaySession" ("id", "userId", "gameSlug", "regionId", "plan", "status", "vmName", "startedAt", "bootAt", "rigReadyAt", "connectedAt", "runningAt", "updatedAt")
      VALUES ('live-1', 'live-a', 'live-game', 'mumbai', 'standard', 'running', 'pc-standard-1', now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '5 minutes', now())`);
    const config = { get: () => undefined } as never;
    log = new ActivityLog(prisma, config, { activity: { inc() {} }, events: { inc() {} }, tamper: { inc() {} } } as never);
    addresses = new ClientAddresses(prisma);
    servers = createServer((_, res) => (asked++, res.end(JSON.stringify(answer)))).listen(0, '127.0.0.1');
    await new Promise((r) => servers.once('listening', r));
    const settings: Record<string, string> = { CARDS_URL: `http://127.0.0.1:${(servers.address() as AddressInfo).port}/pcs` };
    load = new PcLoadService(prisma, { get: (k: string) => settings[k], getOrThrow: (k: string) => settings[k] } as never);
  });
  afterAll(async () => {
    servers?.close();
    await db?.$disconnect();
  });

  it('keeps one line for each address of a session, and only for its own player', async () => {
    await addresses.session('session', 'live-a', 'live-1', from('203.0.113.7'));
    await addresses.session('stream', 'live-a', 'live-1', from('203.0.113.7'));
    await addresses.session('stream', 'live-a', 'live-1', from('203.0.113.7', { country: null }));
    await new Promise((r) => setTimeout(r, 5));
    await addresses.session('stream', 'live-a', 'live-1', from('2001:db8::1'));
    await addresses.session('session', 'live-b', 'live-1', from('198.51.100.1'));
    await addresses.session('session', 'live-a', 'no-such-session', from('198.51.100.1'));
    await addresses.session('session', 'live-a', 'live-1', { ip: null, country: null, userAgent: null });
    const rows = await db.clientAddress.findMany({ orderBy: [{ via: 'asc' }, { ip: 'asc' }] });
    expect(rows.map((r) => [r.via, r.ip, r.times, r.country])).toEqual([['session', '203.0.113.7', 1, 'IN'], ['stream', '203.0.113.7', 2, 'IN'], ['stream', '2001:db8::1', 1, 'IN']]);
  });

  it('knows from where a false pass came, without putting the address into the event', async () => {
    for (const ip of ['198.51.100.9', '::ffff:198.51.100.9', '198.51.100.10', 'live-a']) await log.suspicious({ type: 'tamper.bad_stream_pass', userId: null, reason }, ip);
    const [event] = await db.playEvent.findMany({ where: { type: 'tamper.bad_stream_pass', reason }, include: { addresses: { orderBy: { ip: 'asc' } } } });
    expect(event.addresses.map((a) => [a.ip, a.times])).toEqual([['198.51.100.9', 2], ['198.51.100.10', 1]]);
    expect(JSON.stringify(event.data)).not.toContain('198.51');
  });

  it('measures the PC of a running session once, however many processes ask', async () => {
    answer = { cards: [{ card: '0', temperature: 48 }], pcs: [{ vm: 'pc-standard-1', card: '0', use: 71, encoder: 12, memoryMiB: 6000 }, { vm: 'pc-standard-2', card: '1', use: 5 }] };
    expect((await Promise.all([load.measure(), load.measure()])).reduce((a, b) => a + b)).toBe(1);
    const before = asked;
    expect(await load.measure()).toBe(0);
    expect(asked).toBe(before); // a fresh one is there: nobody is asked
    const [h] = await db.hostSample.findMany({ where: { sessionId: 'live-1' } });
    expect([h.vmName, h.gpuPercent, h.encoderPercent, h.gpuMemMiB, h.gpuTempC, h.cpuPercent]).toEqual(['pc-standard-1', 71, 12, 6000, 48, null]);
  });

  it('says so when no server knows the PC, and writes nothing', async () => {
    await db.hostSample.deleteMany({});
    answer = { cards: [], pcs: [] };
    await expect(load.measure()).rejects.toThrow('no answer about pc-standard-1');
    expect(await db.hostSample.count()).toBe(0);
  });

  it('shows all of it in one picture', async () => {
    answer = { cards: [{ card: '0', temperature: 48 }], pcs: [{ vm: 'pc-standard-1', card: '0', use: 71, encoder: 12, memoryMiB: 6000 }] };
    await load.measure();
    await db.$executeRawUnsafe(`INSERT INTO "StreamSample" ("sessionId", "at", "seconds", "fps", "targetFps", "width", "height", "bitrateKbps", "lossPercent", "pingMs") VALUES ('live-1', now(), 10, 59.9, 60, 1920, 1080, 14000, 0.1, 33)`);
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'in_use', "sessionId" = 'live-1' WHERE "name" = 'pc-standard-1'`);
    await db.$executeRawUnsafe(`INSERT INTO "TrafficPeriod" ("environment", "unit", "start", "end", "dimension", "value", "complete", "peakPlaying", "peakOnline", "users", "players") SELECT 'local', 'hour', date_trunc('hour', now()), date_trunc('hour', now()) + interval '1 hour', 'all', '', false, 1, 2, 2, 1`);
    const now = await liveNow(prisma, 'local');
    expect(now.players).toHaveLength(1);
    expect(now.players[0]).toMatchObject({ player: 'Player live-a', game: 'A Game', pc: 'pc-standard-1', server: '10.0.0.1', card: '0', ip: '2001:db8::1', country: 'IN', addresses: 2, fps: 59.9, gpuPercent: 71, encoderPercent: 12, gpuTempC: 48, signals: 0 });
    expect(now.players[0].playedSeconds).toBeGreaterThanOrEqual(299);
    expect(now.pcs).toEqual(expect.arrayContaining([{ size: 'standard', status: 'in_use', n: 1 }, { size: 'standard', status: 'free', n: 1 }, { size: 'performance', status: 'free', n: 1 }]));
    expect(now.servers).toEqual([{ server: '10.0.0.1', pcs: 2, free: 1, playing: 1, cards: 2 }, { server: '10.0.0.2', pcs: 1, free: 1, playing: 0, cards: 1 }]);
    expect(now.today).toMatchObject({ sessions: 1, players: 1 });
    expect(now.hours).toHaveLength(1);
    expect(now.signals[0]).toMatchObject({ type: 'tamper.bad_stream_pass', reason, from: [{ ip: '198.51.100.9', times: 2 }, { ip: '198.51.100.10', times: 1 }] });
    expect(() => JSON.stringify(now)).not.toThrow();
  });

  it('numbers that are older than half a minute are not shown as now', async () => {
    await db.$executeRawUnsafe(`UPDATE "HostSample" SET "at" = now() - interval '40 seconds'`);
    await db.$executeRawUnsafe(`UPDATE "StreamSample" SET "at" = now() - interval '40 seconds'`);
    expect((await liveNow(prisma, 'local')).players[0]).toMatchObject({ gpuPercent: null, fps: null });
  });

  it('the finished session has it too, and everything goes with the account', async () => {
    const [row] = await db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM "SessionReport" WHERE "id" = 'live-1'`;
    expect(row).toMatchObject({ machine: 'pc-standard-1', ip: '2001:db8::1', country: 'IN', addresses: 2 });
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status" = 'free', "sessionId" = NULL`);
    await db.user.delete({ where: { id: 'live-a' } });
    expect(await db.clientAddress.count({ where: { via: { not: 'tamper' } } })).toBe(0);
  });
});
