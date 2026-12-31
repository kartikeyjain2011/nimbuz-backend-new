import { describe, expect, it } from 'vitest';
import { ActivityLog, playKafkaMessage } from './activity-log.service';

describe('play events on Confluent', () => {
  it('publishes the event id and type, keyed by the user', () => {
    const wire = playKafkaMessage({ id: 'evt_1', type: 'queue.joined', userId: 'user_1' });
    expect(wire.key).toBe('user_1');
    expect(JSON.parse(wire.value)).toEqual({ id: 'evt_1', type: 'queue.joined' });
    expect(wire.value).not.toMatch(/password|token|card|secret/i);
  });

  it('a second delivery does not write another play row and does not run the handler again', async () => {
    const row = {
      id: 'evt_1',
      seq: 1n,
      type: 'queue.joined',
      at: new Date(),
      userId: 'user_1',
      regionId: null,
      queueEntryId: null,
      sessionId: null,
      trialPassId: null,
      rigName: null,
      gameSlug: 'shadow',
      reason: null,
      data: { game: 'shadow' },
      publishedAt: null as Date | null,
      handledAt: null as Date | null,
    };
    const rows = new Map([[row.id, row]]);
    let inserts = 0;
    let runs = 0;
    const prisma = {
      async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
        const sql = Array.from(strings).join(' ');
        if (sql.includes('SELECT *')) {
          const found = rows.get(String(values[0]));
          return found ? [found] : [];
        }
        if (sql.includes('AS until')) return [{ until: new Date(Date.now() + 60_000) }];
        return [];
      },
      async $executeRaw(strings: TemplateStringsArray) {
        const sql = Array.from(strings).join(' ');
        if (sql.includes('INSERT INTO "PlayEvent"')) inserts += 1;
        if (sql.includes('publishedAt')) row.publishedAt = new Date();
        if (sql.includes('handledAt')) row.handledAt = new Date();
        return 1;
      },
    };
    const log = new ActivityLog(prisma as never, { get: () => undefined } as never, { activity: { inc() {} }, events: { inc() {} } } as never);
    log.on({ name: 'once', types: ['queue.joined'], run: async () => { runs += 1; } });

    expect(await log.deliver('evt_1', 'queue.joined')).toBe(true);
    expect(await log.deliver('evt_1', 'queue.joined')).toBe(true);
    expect(await log.deliver('missing', 'queue.joined')).toBe(false);

    expect(inserts).toBe(0);
    expect(rows.size).toBe(1);
    expect(runs).toBe(1);
    expect(row.publishedAt).toBeInstanceOf(Date);
    expect(row.handledAt).toBeInstanceOf(Date);
  });
});
