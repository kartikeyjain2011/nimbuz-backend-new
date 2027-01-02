import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Registry } from 'prom-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import { PlaySessionMetrics, SIGNS } from './play-session.metrics';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('numbers of the sessions, on PostgreSQL', () => {
  let db: PrismaClient, all: PlaySessionMetrics;
  const registry = new Registry();
  const read = async (name: string) => Object.fromEntries(((await registry.getSingleMetric(name)!.get()).values as { labels: Record<string, string>; value: number }[]).map((v) => [Object.values(v.labels).join('|'), v.value]));

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    for (const t of ['PlaySession', 'Rig']) await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
    await db.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" LIKE 'metrics-%'`);
    await db.region.upsert({ where: { id: 'mumbai' }, create: { id: 'mumbai', name: 'Mumbai', country: 'IN' } as never, update: {} });
    await db.game.upsert({ where: { slug: 'metrics-game' }, create: { slug: 'metrics-game', title: 'A Game' } as never, update: {} });
    await db.gameVolume.upsert({ where: { id: 'METRICS' }, create: { id: 'METRICS' }, update: {} });
    await db.gameInstall.upsert({ where: { id: 'metrics-install' }, create: { id: 'metrics-install', volumeId: 'METRICS', gameSlug: 'metrics-game', launcher: 'steam', productId: '1', title: 'A Game', path: 'A', status: 'missing', missingSince: new Date() }, update: {} });
    // started, first picture after, the game ran after (seconds); ended that many minutes ago
    const sessions = [
      { end: 'user', ago: 5, picture: 2, game: 60 }, { end: 'user', ago: 90, picture: 4, game: 100 }, { end: 'seat_broken', ago: 10, picture: 3 },
      { end: 'seat_broken', ago: 60 * 24 * 3, picture: 900 }, { end: 'boot_failed', ago: 60 * 24 * 9 }, { end: 'game_not_started', ago: 20, picture: 6, why: 'no_sign_in' }, { end: 'game_not_started', ago: 30, picture: 5, why: 'did_not_start' },
    ];
    for (const [i, s] of sessions.entries()) {
      const id = `metrics-${i}`, ended = `now() - interval '${s.ago} minutes'`, started = `${ended} - interval '20 minutes'`;
      await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "email", "updatedAt") VALUES ('${id}', '${id}@test.invalid', now())`);
      await db.$executeRawUnsafe(`INSERT INTO "PlaySession" ("id", "userId", "gameSlug", "regionId", "plan", "status", "startedAt", "bootAt", "rigReadyAt", "connectedAt", "runningAt", "endedAt", "endReason")
        VALUES ('${id}', '${id}', 'metrics-game', 'mumbai', 'standard', '${s.end === 'boot_failed' ? 'failed' : 'ended'}', ${started}, ${started}, ${started}, ${s.picture ? `${started} + interval '${s.picture} seconds'` : 'NULL'}, ${s.game ? `${started} + interval '${s.picture! + s.game} seconds'` : 'NULL'}, ${ended}, '${s.end}')`);
      if (s.why) {
        await db.$executeRawUnsafe(`INSERT INTO "GameLaunch" ("id", "sessionId", "installId", "rigName", "state", "reason", "openedAt", "cleanedAt") VALUES ('${id}', '${id}', 'metrics-install', 'pc-standard-1', 'failed', '${s.why}', now(), now())`);
      }
    }
    for (const [name, tier, status] of [['pc-standard-1', 'standard', 'free'], ['pc-standard-2', 'standard', 'offline'], ['pc-performance-1', 'performance', 'offline']])
      await db.$executeRawUnsafe(`INSERT INTO "Rig" ("name", "regionId", "tier", "provider", "status", "updatedAt") VALUES ('${name}', 'mumbai', '${tier}', 'managed', '${status}', now())`);
    // one that the team took out of service isn't one that nobody can get
    await db.$executeRawUnsafe(`INSERT INTO "Rig" ("name", "regionId", "tier", "provider", "status", "outSince", "updatedAt") VALUES ('pc-performance-2', 'mumbai', 'performance', 'managed', 'free', now(), now())`);
    all = new PlaySessionMetrics(db as PrismaService, registry);
    await all.refresh();
  });
  afterAll(() => db?.$disconnect());

  it('says why sessions ended and whether that was our doing', async () => {
    const over = await read('nimbus_sessions_over');
    expect([over['user||none|hour'], over['user||none|week']]).toEqual([1, 2]);
    expect([over['seat_broken||ours|hour'], over['seat_broken||ours|week']]).toEqual([1, 2]);
    expect([over['game_not_started|did_not_start|ours|hour'], over['game_not_started|no_sign_in|none|hour']]).toEqual([1, 1]);
    // older than a week; and what never happened is there as a zero
    expect([over['boot_failed||ours|week'], over['rig_lost||ours|hour']]).toEqual([0, 0]);
  });

  it('knows how long the picture and the game took', async () => {
    const start = await read('nimbus_play_start_seconds');
    expect([start['picture|half'], start['game|half'], start['game|most']]).toEqual([4, 80, 96]);
    expect(await read('nimbus_play_start_sessions')).toEqual({ started: 5, picture: 5, game: 2 });
  });

  it('a size without a free PC is a zero, not a gap', async () => {
    const pcs = await read('nimbus_pcs');
    expect([pcs['standard|free'], pcs['standard|offline'], pcs['standard|out'], pcs['performance|free'], pcs['performance|offline'], pcs['performance|out']]).toEqual([1, 1, 0, 0, 1, 1]);
  });

  it('counts signs of tampering of the last half hour, and every kind is there even when there are none', async () => {
    const note = (type: string, ago: string) => db.$executeRawUnsafe(`INSERT INTO "PlayEvent" ("id", "type", "at") VALUES (gen_random_uuid()::text, '${type}', now() - interval '${ago}')`);
    // nothing can be taken out of this log, so what earlier runs wrote may still count
    const before = await read('nimbus_tampering');
    expect(Object.keys(before).sort()).toEqual(Object.entries(SIGNS).map(([type, weight]) => `${type}|${weight}`).sort());
    await note('tamper.second_account', '1 minute');
    await note('tamper.second_account', '29 minutes');
    await note('tamper.second_account', '31 minutes');
    await note('tamper.metric_gap', '2 minutes');
    await note('session.created', '2 minutes');
    await all.refresh();
    const now = await read('nimbus_tampering');
    expect(now).toEqual({ ...before, 'tamper.second_account|grave': before['tamper.second_account|grave'] + 2, 'tamper.metric_gap|light': before['tamper.metric_gap|light'] + 1 });
  });

  it('keeps the last numbers when the database is gone, and their age gives it away', async () => {
    const [at] = Object.values(await read('nimbus_numbers_read_timestamp_seconds'));
    expect(Date.now() / 1000 - at).toBeLessThan(30);
    const gone = new Registry(), blind = new PlaySessionMetrics({ $queryRaw: () => Promise.reject(new Error('gone')), $queryRawUnsafe: () => Promise.reject(new Error('gone')) } as never, gone);
    await blind.refresh();
    expect((await gone.getSingleMetric('nimbus_numbers_read_timestamp_seconds')!.get()).values[0]?.value ?? 0).toBe(0);
  });
});
