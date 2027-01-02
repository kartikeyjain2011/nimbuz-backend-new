import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KafkaLink, Outgoing, Reader } from '../kafka/kafka-link.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ActivityLog, type ActivityType } from './activity-log.service';

/** A topic with one partition and a bad line on demand. Two processes are on it; one of them reads, as Kafka does it. */
class Topic {
  kept: (Outgoing & { topic: string })[] = [];
  line: 'ok' | 'closed' | 'hangs' | 'slow' | 'loses' | 'doubles' = 'ok';
  private readonly links: { read?: Reader; opened: (() => void)[] }[] = [];

  link() {
    const me: (typeof this.links)[number] = { opened: [] };
    this.links.push(me);
    const open = () => this.line !== 'closed', slow = () => this.line === 'slow';
    return {
      enabled: true,
      get up() { return open(); },
      get quick() { return open() && !slow(); },
      open,
      state: undefined,
      read: (_: string, __: number, read: Reader) => (me.read = read),
      onOpen: (run: () => void) => me.opened.push(run),
      send: async (topic: string, messages: Outgoing[]) => {
        if (this.line === 'closed') throw new Error('not connected');
        if (this.line === 'hangs') {
          await new Promise((r) => setTimeout(r, 1_500));
          this.line = 'closed';
          throw new Error('Local: Message timed out');
        }
        if (this.line === 'slow') await new Promise((r) => setTimeout(r, 1_000));
        this.kept.push(...messages.map((m) => ({ ...m, topic })));
        if (this.line === 'loses') return; // it has them, but they don't come back
        const again = this.line === 'doubles' ? [...messages, ...messages] : messages;
        void (async () => { for (const m of again) await this.links[0].read!({ key: m.key, value: m.value }); })();
      },
    } as unknown as KafkaLink;
  }
  /** The way is open (again). */
  back() {
    this.line = 'ok';
    for (const l of this.links) l.opened.forEach((run) => run());
  }
}

describe.skipIf(!process.env.TEST_LIBRARY_DATABASE_URL)('handing events on, on PostgreSQL', () => {
  let db: PrismaClient, topic: Topic, logs: ActivityLog[], done: string[];
  const quiet = { activity: { inc() {} }, events: { inc() {} }, activityWaiting: { set() {} }, activityOldest: { set() {} }, activityUnpublished: { set() {} } } as never;
  const TYPES = ['session.playing', 'session.ended'] as const;

  beforeAll(() => {
    const url = new URL(process.env.TEST_LIBRARY_DATABASE_URL!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/nimbuz_library_test')) throw new Error('Expected a local database named nimbuz_library_test…');
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
  });
  afterAll(() => db?.$disconnect());
  beforeEach(async () => {
    // only ever on this throwaway database (checked above)
    await db.$executeRawUnsafe(`ALTER TABLE "PlayEvent" DISABLE TRIGGER USER`);
    await db.$executeRawUnsafe(`TRUNCATE "PlayEvent", "HandledEvent", "WorkerLease", "User" CASCADE`);
    await db.$executeRawUnsafe(`ALTER TABLE "PlayEvent" ENABLE TRIGGER USER`);
    await db.user.createMany({ data: ['a', 'b', 'c'].map((id) => ({ id })) });
    topic = new Topic();
    done = [];
    logs = [1, 2].map(() => {
      const log = new ActivityLog(db as PrismaService, { get: () => undefined } as never, quiet, topic.link());
      log.on({ name: 'count', types: TYPES, run: async (e) => void (await log.once('count', e.id, async () => void done.push(e.id))) });
      return log;
    });
  });
  afterEach(() => Promise.all(logs.map((l) => l.onModuleDestroy())));

  const happen = (n: number, who = ['a', 'b', 'c']) => logs[0].record(Array.from({ length: n }, (_, i) => ({ type: TYPES[i % 2] as ActivityType, userId: who[i % who.length] })));
  const rows = () => db.playEvent.findMany({ orderBy: { seq: 'asc' } });
  /** Both processes look every now and then, as they do in real life. */
  const wait = async (what: 'handledAt' | 'publishedAt', n: number, ms: number) => {
    const from = Date.now();
    await vi.waitFor(async () => {
      logs.forEach((l) => l.kick());
      expect(await db.playEvent.count({ where: { [what]: { not: null } } })).toBe(n);
    }, { timeout: ms, interval: 50 });
    return Date.now() - from;
  };
  const inOrder = (ids: string[], all: { id: string; userId: string | null }[]) => {
    for (const u of ['a', 'b', 'c']) expect(ids.filter((id) => all.find((r) => r.id === id)!.userId === u)).toEqual(all.filter((r) => r.userId === u && ids.includes(r.id)).map((r) => r.id));
  };

  it.each(['ok', 'doubles'] as const)('line %s: everything goes there and comes back, each event counts once, one player\'s in order', async (line) => {
    topic.line = line;
    await happen(60);
    await wait('handledAt', 60, 8_000);
    const all = await rows();
    expect(new Set(done).size).toBe(60);
    expect(done).toHaveLength(60);
    inOrder(done, all);
    expect(topic.kept.map((m) => JSON.parse(m.value).id)).toEqual(all.map((r) => r.id));
    expect(topic.kept.every((m) => /^[abc]$/.test(m.key) && Object.keys(JSON.parse(m.value)).sort().join() === 'id,type')).toBe(true);
  }, 15_000);

  it('a slow line: what follows from the events does not wait for it', async () => {
    topic.line = 'slow';
    await happen(20);
    expect(await wait('handledAt', 20, 4_000)).toBeLessThan(900); // the line alone takes a second
    await wait('publishedAt', 20, 4_000);
    expect([topic.kept.length, done.length, new Set(done).size]).toEqual([20, 20, 20]);
  }, 10_000);

  it('line closed: nobody waits for it, and later it gets everything, in order, without anything counting again', async () => {
    topic.line = 'closed';
    await happen(30);
    expect(await wait('handledAt', 30, 4_000)).toBeLessThan(1_500); // not a minute, as before
    expect([topic.kept.length, done.length, await db.playEvent.count({ where: { publishedAt: null } })]).toEqual([0, 30, 30]);
    await happen(5);
    topic.back();
    await wait('publishedAt', 35, 4_000);
    await wait('handledAt', 35, 8_000);
    expect(topic.kept.map((m) => JSON.parse(m.value).id)).toEqual((await rows()).map((r) => r.id));
    expect([done.length, new Set(done).size]).toEqual([35, 35]);
  }, 20_000);

  it('a line that hangs holds up the sending, not what follows from the events', async () => {
    topic.line = 'hangs';
    await happen(10);
    expect(await wait('handledAt', 10, 6_000)).toBeLessThan(3_500); // 1.5 s until the sender gives up, then at once
    expect([topic.kept.length, done.length]).toEqual([0, 10]);
    topic.back();
    await wait('publishedAt', 10, 4_000);
    expect([topic.kept.length, done.length]).toEqual([10, 10]);
  }, 15_000);

  it('what does not come back within seconds is done without it', async () => {
    topic.line = 'loses';
    await happen(10);
    await wait('publishedAt', 10, 3_000);
    expect(done).toHaveLength(0);
    const ms = await wait('handledAt', 10, 9_000);
    expect(ms).toBeGreaterThan(3_000);
    expect(ms).toBeLessThan(7_000);
    expect([done.length, new Set(done).size]).toEqual([10, 10]);
  }, 15_000);

  it('a player whose event takes long holds up nobody else', async () => {
    const log = logs[0];
    let free = () => {};
    const stuck = new Promise<void>((r) => (free = r)), others: string[] = [];
    log.on({ name: 'slow', types: ['trial.used'], run: () => stuck });
    log.on({ name: 'others', types: ['trial.started'], run: async (e) => void others.push(e.userId!) });
    await log.record([{ type: 'trial.used', userId: 'a' }, { type: 'trial.started', userId: 'b' }, { type: 'trial.started', userId: 'c' }]);
    log.kick();
    await vi.waitFor(() => expect(others.sort()).toEqual(['b', 'c']), { timeout: 2_000 });
    free();
    await wait('handledAt', 3, 4_000);
  }, 10_000);

  it('one process at a time sends; when it is gone, the other one goes on', async () => {
    await happen(4);
    logs[0].kick();
    await vi.waitFor(() => expect(topic.kept.length).toBe(4), { timeout: 2_000 });
    await happen(2);
    logs[1].kick(); // the lease is still the first one's
    await new Promise((r) => setTimeout(r, 200));
    expect(topic.kept.length).toBe(4);
    await logs[0].onModuleDestroy(); // gives the lease back
    logs[1].kick();
    await vi.waitFor(() => expect(topic.kept.length).toBe(6), { timeout: 2_000 });
  }, 10_000);
});
