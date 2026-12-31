import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { ActivityLog } from './activity-log.service';

// Opt in with a migrated local TEST_DATABASE_URL. No Nest bootstrap, Kafka consumer or shared test rows.
describe.skipIf(!process.env.TEST_DATABASE_URL)(
  'PostgreSQL play outbox',
  () => {
    const schema = `outbox_${randomUUID().replaceAll('-', '')}`;
    let pool: Pool;
    let prisma: PrismaClient;
    let log: ActivityLog;

    beforeAll(async () => {
      const url = new URL(process.env.TEST_DATABASE_URL!);
      if (url.host !== '127.0.0.1:54320' || url.pathname !== '/nimbuz_test')
        throw new Error('Expected local nimbuz_test');
      url.search = '';
      pool = new Pool({
        connectionString: url.href,
        options: `-c search_path=${schema}`,
      });
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(`
      CREATE TABLE "PlayEvent" (LIKE public."PlayEvent" INCLUDING ALL);
      ALTER TABLE "PlayEvent" ALTER COLUMN seq DROP DEFAULT;
      ALTER TABLE "PlayEvent" ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY;
      CREATE TABLE "HandledEvent" (LIKE public."HandledEvent" INCLUDING ALL);
      CREATE TABLE "Game" (LIKE public."Game" INCLUDING ALL);
      CREATE TABLE "TrialPass" (LIKE public."TrialPass" INCLUDING ALL);
      INSERT INTO "Game" (slug, title, "updatedAt") VALUES ('game', 'Game', now());
      CREATE TABLE "PlaySession" (LIKE public."PlaySession" INCLUDING ALL)`);
      prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema }) });
      log = new ActivityLog(
        prisma as PrismaService,
        { get: () => undefined } as never,
        { activity: { inc() {} }, events: { inc() {} } } as never,
      );
    });

    afterAll(async () => {
      await prisma?.$disconnect();
      if (pool) {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await pool.end();
      }
    });

    it('ignores duplicate source IDs and defers out-of-order deliveries without blocking other players', async () => {
      const seen: string[] = [];
      log.on({
        name: 'queue',
        types: ['queue.joined'],
        run: async (event) => {
          seen.push(event.id);
        },
      });
      const first = {
        type: 'queue.joined',
        userId: 'one',
        sourceId: 'join',
      } as const;
      await log.record([
        first,
        first,
        { ...first, sourceId: 'later' },
        { ...first, userId: 'two', sourceId: 'other' },
      ]);
      const { rows } = await pool.query<{ id: string }>(
        'SELECT id FROM "PlayEvent" ORDER BY seq',
      );
      expect(rows).toHaveLength(3);
      const [a, b, c] = rows.map((r) => r.id);
      const send = (id: string) => log.deliver(id, first.type);
      expect(await send(b)).toBe(false);
      await send(c);
      await Promise.all([send(a), send(a)]);
      await send(b);
      await send(b);
      expect(seen).toEqual([c, a, b]);
    });

    it('rolls back a failed effect and its deduplication marker together', async () => {
      await expect(
        log.once('stats', 'test', async (tx) => {
          await log.add(tx, [{ type: 'session.ended', userId: null }]);
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      expect(
        (
          await pool.query(
            `SELECT 1 FROM "PlayEvent" WHERE type = 'session.ended'`,
          )
        ).rowCount,
      ).toBe(0);
      expect(await log.once('stats', 'test', async () => {})).toBe(true);
      expect(await log.once('stats', 'test', async () => {})).toBe(false);
    });

    it('rolls back a heartbeat if its reconnect notice fails, then writes one notice for racing retries', async () => {
      await pool.query(`
      INSERT INTO "PlaySession" (id, "userId", "gameSlug", "regionId", plan, status, "startedAt", "runningAt", "lastSeenAt")
      VALUES ('s', 'player', 'game', 'region', 'standard', 'running', now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '1 minute');
      UPDATE "PlaySession" SET "awayNotedAt" = now() - interval '20 seconds' WHERE id = 's';
      ALTER TABLE "PlayEvent" ADD CONSTRAINT reject_notice CHECK (type <> 'session.reconnected')`);
      const stub = {} as never;
      const sessions = new SessionsService(
        prisma as PrismaService,
        stub,
        stub,
        stub,
        stub,
        stub,
        stub,
        log,
        stub,
      );
      const heartbeat = () => sessions.seen('player', 's', true);
      await expect(heartbeat()).rejects.toThrow();
      await pool.query('ALTER TABLE "PlayEvent" DROP CONSTRAINT reject_notice');
      await Promise.all([heartbeat(), heartbeat()]);
      const { rows } = await pool.query(
        `SELECT data FROM "PlayEvent" WHERE type = 'session.reconnected'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].data.awaySeconds).toBeGreaterThanOrEqual(60);
    });
  },
);
