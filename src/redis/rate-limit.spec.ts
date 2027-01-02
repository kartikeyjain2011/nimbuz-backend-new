import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SharedRateLimit } from './rate-limit';

/** Redis as far as the rate limit uses it. */
function redis() {
  const sums = new Map<string, number>();
  let commands = 0, mode: 'ok' | 'silent' | 'deaf' | 'off' = 'ok';
  const pipeline = () => {
    const todo: (() => number)[] = [];
    const p = { incrby: (k: string, n: number) => (todo.push(() => (sums.set(k, (sums.get(k) ?? 0) + n), sums.get(k)!)), p), pexpireat: () => (todo.push(() => 1), p), exec: async () => todo.map((t) => t()) };
    return p;
  };
  const service = {
    get there() { return mode !== 'off'; },
    key: (k: string) => `live:${k}`,
    blind: (k: string) => Buffer.from(k).toString('base64url').slice(-22),
    attempt: async (work: (c: { pipeline: typeof pipeline }) => Promise<unknown>, n = 1) => {
      if (mode === 'off') return null;
      commands += n;
      if (mode === 'silent') return new Promise(() => {}); // takes it and never answers
      const value = await work({ pipeline });
      return mode === 'deaf' ? null : { value }; // it counted, but the answer got lost
    },
  };
  return { service: service as never, sums, commands: () => commands, be: (m: typeof mode) => (mode = m) };
}

describe('rate limits over several copies of the API', () => {
  beforeEach(() => vi.useFakeTimers({ now: 1_800_000_000_000 + 1_000 }));
  afterEach(() => vi.useRealTimers());
  const hit = (s: SharedRateLimit, key = 'someone', limit = 120) => s.increment(key, 60_000, limit, 60_000, 'default');
  /** One request after the other, as `who` says, until one is refused. */
  const allowed = async (copies: SharedRateLimit[], who: (i: number) => number, most = 1_000, limit = 120) => {
    for (let i = 0; i < most; i++) {
      if ((await hit(copies[who(i)], 'someone', limit)).isBlocked) return i;
      await Promise.resolve(); await vi.advanceTimersByTimeAsync(0);
    }
    return most;
  };

  it('counts somebody together who spreads over two copies, and never blocks too early', async () => {
    const r = redis(), copies = [new SharedRateLimit(r.service), new SharedRateLimit(r.service)];
    const n = await allowed(copies, (i) => i % 2);
    expect(n).toBeGreaterThanOrEqual(120);
    expect(n).toBeLessThanOrEqual(132);
    // and then at both
    for (let i = 0; i < 12; i++) await hit(copies[i % 2]), await vi.advanceTimersByTimeAsync(0);
    expect((await Promise.all(copies.map((c) => hit(c)))).map((x) => [x.isBlocked, x.timeToBlockExpire > 0])).toEqual([[true, true], [true, true]]);
    // the next minute after the block is a new one
    vi.advanceTimersByTime(61_000);
    expect(await hit(copies[0])).toMatchObject({ isBlocked: false, totalHits: 1 });
  });

  it('never lets anybody far over a limit and never stops anybody below it, however the requests are spread', async () => {
    let seed = 11;
    const dice = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    for (const limit of [10, 20, 120, 3_000]) {
      for (let round = 0; round < 15; round++) {
        const r = redis(), copies = Array.from({ length: 1 + Math.floor(dice() * 3) }, () => new SharedRateLimit(r.service)), lean = dice();
        const n = await allowed(copies, () => (dice() < lean ? 0 : Math.floor(dice() * copies.length)), 20_000, limit);
        expect(n, `limit ${limit}, ${copies.length} copies`).toBeGreaterThanOrEqual(limit);
        expect(n, `limit ${limit}, ${copies.length} copies`).toBeLessThanOrEqual(Math.ceil(limit * (1 + 2 / 3)) + 2);
      }
    }
  });

  it('costs nothing for somebody far below a limit, and little for somebody at it', async () => {
    const r = redis(), s = new SharedRateLimit(r.service);
    for (let i = 0; i < 39; i++) await hit(s);
    for (let i = 0; i < 180; i++) await hit(s, 'stream manager', 60_000);
    expect(r.commands()).toBe(0);
    expect(await allowed([s], () => 0)).toBe(81); // 39 + 81 = 120
    for (let i = 0; i < 5_000; i++) await hit(s); // blocked: not a single command more
    expect(r.commands()).toBeLessThanOrEqual(2 * 18);
  });

  it.each(['silent', 'off'] as const)('Redis %s: nobody waits, and each copy counts alone', async (mode) => {
    const r = redis(), s = new SharedRateLimit(r.service);
    r.be(mode);
    const from = performance.now();
    for (let i = 0; i < 120; i++) expect((await hit(s)).isBlocked).toBe(false);
    expect((await hit(s)).isBlocked).toBe(true);
    expect(performance.now() - from).toBeLessThan(200);
  });

  it('an answer that gets lost makes nobody count twice', async () => {
    const r = redis(), s = new SharedRateLimit(r.service);
    r.be('deaf');
    for (let i = 0; i < 80; i++) await hit(s), await vi.advanceTimersByTimeAsync(0);
    r.be('ok');
    expect(await allowed([s], () => 0)).toBe(40);
  });

  it('what was counted while Redis was away is told when it is back', async () => {
    const r = redis(), copies = [new SharedRateLimit(r.service), new SharedRateLimit(r.service)];
    r.be('off');
    for (let i = 0; i < 100; i++) expect((await hit(copies[i % 2])).isBlocked).toBe(false);
    r.be('ok');
    const more = await allowed(copies, (i) => i % 2);
    expect(100 + more).toBeGreaterThanOrEqual(120);
    expect(100 + more).toBeLessThanOrEqual(136);
  });

  it('keeps nothing once the minute is over', async () => {
    const r = redis(), s = new SharedRateLimit(r.service);
    for (let i = 0; i < 500; i++) await hit(s, `k${i}`);
    await vi.advanceTimersByTimeAsync(130_000);
    expect((s as unknown as { counts: Map<string, unknown> }).counts.size).toBe(0);
  });
});
