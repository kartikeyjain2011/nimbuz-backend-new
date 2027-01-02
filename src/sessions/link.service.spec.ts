import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service';
import type { RedisService } from '../redis/redis.service';
import { LinkService } from './link.service';

/** What Redis does with the two commands that are used, one command at a time, with a moment between them. */
function redis() {
  const kept = new Map<string, { mark: string; group: string }>();
  let clashes = 0;
  const client = {
    hgetall: async (key: string) => {
      await Promise.resolve();
      const h = kept.get(key);
      return h ? { mark: h.mark, group: JSON.parse(h.group) } : null;
    },
    eval: async (_script: string, [key]: string[], [was, mark, group]: string[]) => {
      await Promise.resolve();
      if ((kept.get(key)?.mark ?? '') !== was) return ++clashes && 0;
      kept.set(key, { mark, group });
      return 1;
    },
  };
  let down = false;
  const service = { enabled: true, key: (k: string) => k, blind: (k: string) => k, attempt: async (work: (c: typeof client) => Promise<unknown>) => (down ? null : { value: await work(client) }) } as unknown as RedisService;
  return { service, kept, clashes: () => clashes, fail: () => (down = true) };
}

const prisma = (find = vi.fn(async ({ where }: { where: { id: string } }) => ({ userId: `user-${where.id}`, status: 'running' }))) => ({ playSession: { findUnique: find } }) as unknown as PrismaService;

/** The same line of numbers every time. */
function dice(seed = 7) {
  return () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ now: 1_800_000_000_000 });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('LinkService', () => {
  it('keeps 54 players on 3 nodes playable, whichever API process each report reaches', async () => {
    const r = redis();
    const api = [new LinkService(prisma(), r.service), new LinkService(prisma(), r.service)];
    const roll = dice();
    // 18 homes with two players on a line too small for both, and 18 players on their own
    const homes = Array.from({ length: 36 }, (_, i) => ({ ip: `49.36.${i}.1`, line: i < 18 ? 38_500 : 60_000, players: (i < 18 ? [`${i}a`, `${i}b`] : [`${i}a`]).map((id, n) => ({ id, fps: n ? 120 : 60, wants: n ? 35_000 : 53_000, cap: Infinity })) }));
    expect(homes.flatMap((h) => h.players)).toHaveLength(54);

    const late: number[] = [];
    for (let t = 0; t < 120; t += 2) {
      await Promise.all(
        homes.map(async (h) => {
          const sent = h.players.map((p) => Math.min(p.wants, p.cap));
          const kept = Math.min(1, h.line / sent.reduce((a, b) => a + b, 0));
          if (t >= 14) late.push((1 - kept) * 100);
          await Promise.all(
            h.players.map(async (p, n) => {
              const { share } = await api[roll() < 0.5 ? 0 : 1].report(`user-${p.id}`, p.id, h.ip, { goodputKbps: sent[n] * kept, lossPercent: (1 - kept) * 100, targetFps: p.fps, height: 1080 });
              if (share) p.cap = share.capKbps;
            }),
          );
        }),
      );
      vi.advanceTimersByTime(2_000);
    }
    expect(Math.max(...late)).toBeLessThan(8);
    expect(late.filter((l) => l === 0).length / late.length).toBeGreaterThan(0.95);
    for (const h of homes) for (const p of h.players) expect(p.cap, p.id).toBeGreaterThan(h.players.length === 2 ? 12_000 : 1e9);
    // both reports of a home arrived at the same moment every time, so they did get in each other's way
    expect(r.clashes()).toBeGreaterThan(0);
  });

  it('goes by the ABR server where there is one, and carries on without it when it fails', async () => {
    vi.stubEnv('ABR_URL', 'http://abr');
    vi.stubEnv('ABR_SECRET', 's'.repeat(32));
    const calls: { url: string; init: RequestInit }[] = [];
    let up = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (!up) throw new Error('down');
      return new Response(JSON.stringify({ share: { capKbps: 9_000, version: 4 } }));
    });
    try {
      const api = new LinkService(prisma(), redis().service);
      const lossy = { goodputKbps: 19_000, lossPercent: 50, targetFps: 60, height: 1080 };
      expect(await api.report('user-a', 'a', '1.2.3.4', lossy)).toEqual({ share: { capKbps: 9_000, version: 4 } });
      expect(calls[0].url).toBe('http://abr/v1/report');
      expect((calls[0].init.headers as Record<string, string>)['x-nimbus-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
      up = false;
      expect((await api.report('user-a', 'a', '1.2.3.4', lossy)).share).toBeNull();
      expect((await api.report('user-b', 'b', '1.2.3.4', lossy)).share).not.toBeNull();
      expect(calls).toHaveLength(2); // left alone for a moment, so a dead server costs no one time
      up = true;
      vi.advanceTimersByTime(10_001);
      expect((await api.report('user-a', 'a', '1.2.3.4', lossy)).share).toEqual({ capKbps: 9_000, version: 4 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('carries on by itself when Redis stops answering', async () => {
    const r = redis();
    const api = new LinkService(prisma(), r.service);
    r.fail();
    const lossy = { goodputKbps: 19_000, lossPercent: 50, targetFps: 60, height: 1080 };
    await api.report('user-a', 'a', '1.2.3.4', lossy);
    expect((await api.report('user-b', 'b', '1.2.3.4', lossy)).share).not.toBeNull();
  });

  it("answers only for the player's own running session, and looks that up once a minute", async () => {
    const find = vi.fn(async () => ({ userId: 'me', status: 'running' }));
    const api = new LinkService(prisma(find as never), redis().service);
    const r = { goodputKbps: 1, lossPercent: 0, targetFps: 60, height: 1080 };
    await expect(api.report('someone', 's', '1.1.1.1', r)).rejects.toThrow('Session not found');
    for (let i = 0; i < 10; i++) await api.report('me', 's', '1.1.1.1', r);
    expect(find).toHaveBeenCalledTimes(2);
  });
});
