import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ActivityLog } from '../activity/activity-log.service';
import type { PrismaService } from '../prisma/prisma.service';
import { LaunchService } from './launch.service';
import { RigsService, type ManagedPc } from './rigs.service';
import { StreamTokenService } from './stream-token.service';

// Needs a migrated local database of its own, whose name starts with nimbuz_library_test.
describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('PCs of the stream manager, on PostgreSQL', () => {
  let db: PrismaClient, rigs: RigsService, launches: LaunchService;
  const env: Record<string, string> = { NODE_ENV: 'production', RIG_SOURCE: 'stream-manager', STREAM_TOKEN_SECRET: 'x'.repeat(40), STREAM_DIRECT_URL_TEMPLATE: 'wss://api.test/v1/stream/{vm}' };
  const config = { get: (k: string) => env[k], getOrThrow: (k: string) => env[k] } as never;
  const pc = (n: number, o: Partial<ManagedPc> = {}): ManagedPc => ({ name: `pc-t-${n}`, tier: 'standard', ready: true, ip: `10.244.0.${n}`, ...o });
  const row = (n: number) => db.rig.findUniqueOrThrow({ where: { name: `pc-t-${n}` } });
  const set = (n: number, status: string) => db.$executeRawUnsafe(`UPDATE "Rig" SET "status"='${status}' WHERE "name"='pc-t-${n}'`);

  beforeAll(async () => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
    const prisma = db as PrismaService;
    rigs = new RigsService(prisma, { enabled: false } as never, new StreamTokenService(config), config);
    launches = new LaunchService(prisma, new ActivityLog(prisma, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} } } as never));
  });
  afterAll(() => db?.$disconnect());
  beforeEach(() => db.$executeRawUnsafe(`DELETE FROM "Rig" WHERE "name" LIKE 'pc-t-%'`));

  it('takes them in, with the address of the door, and only gives out ready ones', async () => {
    expect(await rigs.take([pc(1), pc(2, { ready: false }), pc(3, { ip: undefined })], 'mumbai')).toEqual({ freed: ['mumbai'], busy: [] });
    expect(await row(1)).toMatchObject({ status: 'free', provider: 'managed', publicIp: '10.244.0.1', streamUrl: 'wss://api.test/v1/stream/pc-t-1' });
    expect([(await row(2)).status, (await row(3)).status]).toEqual(['offline', 'offline']);
    expect(await rigs.take([pc(1), pc(2)], 'mumbai')).toEqual({ freed: ['mumbai'], busy: [] });
    expect((await row(2)).status).toBe('free');
    expect(await rigs.take([pc(1), pc(2)], 'mumbai')).toEqual({ freed: [], busy: [] });
  });

  it('never changes who has a PC, and says which are not empty', async () => {
    await rigs.take([1, 2, 3, 4].map((n) => pc(n)), 'mumbai');
    await set(1, 'held'); await set(2, 'in_use'); await set(3, 'releasing');
    const { busy } = await rigs.take([1, 2, 3, 4].map((n) => pc(n, { ready: false })), 'mumbai');
    expect(busy.sort()).toEqual(['pc-t-1', 'pc-t-2', 'pc-t-3']);
    expect(await Promise.all([1, 2, 3, 4].map(async (n) => (await row(n)).status))).toEqual(['held', 'in_use', 'releasing', 'offline']);
  });

  it('a PC that failed rests, and one the manager stops naming gets no player', async () => {
    await rigs.take([pc(1), pc(2)], 'mumbai');
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "status"='offline', "retryAt"=now()+interval '5 minutes' WHERE "name"='pc-t-1'`);
    await rigs.take([pc(1), pc(2)], 'mumbai');
    expect((await row(1)).status).toBe('offline');
    await rigs.sync();
    expect((await row(2)).status).toBe('free');
    await db.$executeRawUnsafe(`UPDATE "Rig" SET "seenAt"=now()-interval '2 minutes' WHERE "name"='pc-t-2'`);
    await rigs.sync();
    expect((await row(2)).status).toBe('offline');
  });

  it('gets its new address after a start, and is only given to the next player once it was started as new', async () => {
    await rigs.take([pc(1)], 'mumbai');
    expect((await launches.setup('pc-t-1', '10.244.0.99')).publicIp).toBe('10.244.0.99');
    await set(1, 'releasing');
    const first = (await launches.syncMany(['pc-t-1', 'pc-t-2']))['pc-t-1'];
    expect(first.order).toMatchObject({ do: 'clean' });
    await launches.sync('pc-t-1', null, { id: first.order!.id, clean: false, left: ['steam'] });
    expect((await row(1)).status).toBe('releasing');
    await launches.sync('pc-t-1', null, { id: first.order!.id, clean: true, left: [] });
    expect((await row(1)).status).toBe('free');
    expect(await launches.syncMany(['pc-t-1'])).toEqual({});
  });

  it('two reports at the same time do no harm', async () => {
    const all = Array.from({ length: 60 }, (_, i) => pc(i + 1));
    await Promise.all(Array.from({ length: 8 }, (_, i) => rigs.take(i % 2 ? [...all].reverse() : all, 'mumbai')));
    expect(await db.rig.count({ where: { name: { startsWith: 'pc-t-' }, status: 'free' } })).toBe(60);
  });
});
