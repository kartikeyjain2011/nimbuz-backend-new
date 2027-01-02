import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import { RigsService, type ManagedPc } from '../infra/rigs.service';
import { StreamTokenService } from '../infra/stream-token.service';
import type { PrismaService } from '../prisma/prisma.service';
import { QueueService } from './queue.service';
import { SessionsService } from './sessions.service';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('players are spread over servers and graphics cards, on PostgreSQL', () => {
  let db: PrismaClient, rigs: RigsService, queue: QueueService, sessions: SessionsService;
  const env: Record<string, string> = { NODE_ENV: 'production', RIG_SOURCE: 'stream-manager', STREAM_TOKEN_SECRET: 'x'.repeat(40), STREAM_DIRECT_URL_TEMPLATE: 'wss://api.test/v1/stream/{vm}' };
  const config = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] } as never;
  /** Two servers with two cards each, and two PCs on every card. */
  const pcs: ManagedPc[] = ['n1', 'n2'].flatMap((node) => ['0000:16', '0000:38'].flatMap((card) => [1, 2].map((i) => ({ name: `pc-s-${node}-${card.slice(-2)}-${i}`, tier: 'standard' as const, ready: true, ip: '10.244.0.1', node, card }))));
  const row = (name: string) => db.rig.findUniqueOrThrow({ where: { name } });

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    const prisma = db as PrismaService, nothing = {} as never, count = { inc() {}, observe() {}, set() {}, reset() {} };
    const metrics = { queueWait: count, activity: count, events: count, sessionsEnded: count, rigStart: count } as never;
    const events = new ActivityLog(prisma, { get: () => undefined } as never, metrics);
    rigs = new RigsService(prisma, { enabled: false } as never, new StreamTokenService(config), config);
    queue = new QueueService(prisma, nothing, nothing, nothing, nothing, nothing, rigs, events, metrics, nothing, nothing);
    sessions = new SessionsService(prisma, queue, rigs, new StreamTokenService(config), { plan: async () => 'standard' } as never, { usage: async () => ({ remainingSeconds: 3600 }), refuseWithoutHours() {}, notify() {} } as never, nothing, events, metrics, { pick: async () => null, view: async () => null } as never, { require: async () => ({}) } as never);
  });
  // the other specs use the same database: nothing of these players stays
  const tidy = async () => {
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status"='offline', "sessionId"=NULL, "queueEntryId"=NULL`);
    await db.$executeRawUnsafe(`DELETE FROM "Rig" WHERE "name" LIKE 'pc-s-%' OR "name" LIKE 'pc-t-%'`);
    await db.playSession.deleteMany();
    await db.queueEntry.deleteMany();
    await db.game.deleteMany({ where: { slug: { startsWith: 'game-spread-' } } });
  };
  afterAll(async () => {
    if (!db) return;
    await tidy();
    await db.$disconnect();
  });
  beforeEach(async () => {
    await tidy();
    await rigs.take(pcs, 'mumbai');
  });

  const join = async (id: string) => {
    await db.user.upsert({ where: { id }, create: { id }, update: {} });
    await db.game.upsert({ where: { slug: `game-${id}` }, create: { slug: `game-${id}`, title: id }, update: {} });
    return db.queueEntry.create({ data: { userId: id, gameSlug: `game-${id}`, regionId: 'mumbai', plan: 'standard', priority: 1 } });
  };
  const given = async (entry: { id: string }) => db.rig.findFirstOrThrow({ where: { queueEntryId: entry.id } });

  it('knows where every PC is, notices when one comes back on another card, and keeps it when the manager does not know', async () => {
    expect(await row('pc-s-n1-16-1')).toMatchObject({ node: 'n1', card: '0000:16' });
    await rigs.take([{ ...pcs[0], node: 'n2', card: '0000:ac' }], 'mumbai');
    expect(await row('pc-s-n1-16-1')).toMatchObject({ node: 'n2', card: '0000:ac' });
    await rigs.take([{ ...pcs[0], node: undefined, card: undefined }], 'mumbai');
    expect(await row('pc-s-n1-16-1')).toMatchObject({ node: 'n2', card: '0000:ac' });
  });

  it('four players who come one after the other get four different cards, and the fifth shares one', async () => {
    const places: string[] = [];
    for (const who of ['a', 'b', 'c', 'd', 'e']) {
      const entry = await join(`spread-${who}`);
      await queue.promote('mumbai');
      const rig = await given(entry);
      places.push(`${rig.node} ${rig.card}`);
    }
    expect(new Set(places.slice(0, 4)).size).toBe(4);
    // the second player is on the other server, not on the other card of the same one
    expect(places[0].split(' ')[0]).not.toBe(places[1].split(' ')[0]);
    expect(new Set(places).size).toBe(4);
  });

  it('the same for four who come at once, and nobody gets a PC twice', async () => {
    const all = await Promise.all(['f', 'g', 'h', 'i'].map((x) => join(`spread-${x}`)));
    await Promise.all([queue.promote('mumbai'), queue.promote('mumbai')]);
    const got = await Promise.all(all.map(given));
    expect(new Set(got.map((r) => r.name)).size).toBe(4);
    expect(new Set(got.map((r) => `${r.node} ${r.card}`)).size).toBe(4);
  });

  it('writes the server and the card into the session', async () => {
    const entry = await join('spread-k');
    await queue.promote('mumbai');
    const rig = await given(entry);
    const s = await sessions.start('spread-k', entry.id, {});
    expect(await db.playSession.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ vmName: rig.name, vmNode: rig.node, vmCard: rig.card });
  });
});
