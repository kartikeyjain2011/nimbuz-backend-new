import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisService } from './redis.service';

/** As much of Upstash's REST API as we use, with a line that can be bad. */
const store = new Map<string, unknown>(), seen: string[][] = [];
let mode: 'ok' | 'slow' | 'refuses' | 'gone' | 'slow once' = 'ok', server: Server, url: string;

function run([name, ...args]: string[]): { result?: unknown; error?: string } {
  const c = String(name).toUpperCase();
  seen.push([c, ...args.map(String)]);
  if (c === 'PING') return { result: 'PONG' };
  if (mode === 'refuses') return { error: 'ERR max requests limit exceeded. Limit: 500000' };
  if (c === 'GET') return { result: store.get(args[0]) ?? null };
  if (c === 'SET') return store.set(args[0], args[1]), { result: 'OK' };
  if (c === 'DEL') return { result: store.delete(args[0]) ? 1 : 0 };
  return { error: `ERR unknown command ${c}` };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      if (mode === 'gone') return void req.socket.destroy();
      const answer = () => {
        const b64 = (r: { result?: unknown; error?: string }) => (req.headers['upstash-encoding'] === 'base64' && typeof r.result === 'string' && r.result !== 'OK' ? { result: Buffer.from(r.result).toString('base64') } : r);
        res.setHeader('content-type', 'application/json');
        if (req.headers.authorization !== 'Bearer right') return res.writeHead(401).end(JSON.stringify({ error: 'WRONGPASS invalid or missing auth token' }));
        const asked = JSON.parse(body) as string[] | string[][];
        if (Array.isArray(asked[0])) return res.end(JSON.stringify((asked as string[][]).map(run).map(b64)));
        const r = run(asked as string[]);
        res.writeHead(r.error ? 400 : 200).end(JSON.stringify(b64(r)));
      };
      if (mode === 'slow') setTimeout(answer, 3_000).unref();
      else if (mode === 'slow once') (mode = 'ok'), setTimeout(answer, 320).unref(); // as when the line is being opened
      else answer();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => (server.closeAllConnections(), server.close()));

describe('Redis, which nothing may depend on', () => {
  const made: RedisService[] = [];
  const start = async (o: Record<string, string> = {}) => {
    const r = new RedisService(new ConfigService({ UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: 'right', REDIS_KEY_PREFIX: 'live:', ...o }));
    made.push(r);
    await r.onApplicationBootstrap();
    return r;
  };
  const timed = async <T>(work: () => Promise<T>) => {
    const from = performance.now(), value = await work();
    return { value, ms: performance.now() - from };
  };
  const until = (what: () => boolean) => vi.waitFor(() => { if (!what()) throw new Error('not yet'); }, { timeout: 5_000, interval: 20 });
  beforeEach(() => (store.clear(), (seen.length = 0), (mode = 'ok')));
  afterEach(() => made.splice(0).forEach((r) => r.onModuleDestroy()));

  it('keeps an answer for all copies, and fetches it once however many ask', async () => {
    const [a, b] = [await start(), await start()], compute = vi.fn(async () => ({ free: 58 }));
    const all = await Promise.all(Array.from({ length: 200 }, () => a.cached('nimbus:regions', 3, compute)));
    expect(all.every((x) => x.free === 58)).toBe(true);
    await until(() => store.has('live:nimbus:regions'));
    expect(await b.cached('nimbus:regions', 3, compute)).toEqual({ free: 58 });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(seen.filter(([c]) => c !== 'PING').length).toBe(3); // one GET and one SET at the first copy, one GET at the second
  });

  it('forgets an answer that is no longer true', async () => {
    const r = await start();
    let left = 5;
    expect(await r.cached('nimbus:pricing', 30, async () => left)).toBe(5);
    await until(() => store.has('live:nimbus:pricing'));
    left = 4;
    r.del('nimbus:pricing');
    await until(() => !store.has('live:nimbus:pricing'));
    expect(await r.cached('nimbus:pricing', 30, async () => left)).toBe(4);
  });

  it.each([['slow', 'timeout'], ['gone', 'fetch failed|socket|closed|ECONN']] as const)('%s: nobody waits, and it is used again by itself when it is back', async (bad, why) => {
    const r = await start();
    mode = bad;
    // the first one may find out, all others don't even notice
    const first = await timed(() => r.cached('nimbus:regions', 3, async () => 'ours'));
    expect(first.value).toBe('ours');
    expect(first.ms).toBeLessThan(120);
    await until(() => !r.state.up);
    expect(r.state.problem).toMatch(new RegExp(why, 'i'));
    const later = await timed(() => Promise.all(Array.from({ length: 50 }, (_, i) => r.cached(`k${i}`, 3, async () => i))));
    expect(later.ms).toBeLessThan(30);
    expect(await r.attempt((c) => c.get('x'))).toBeNull();
    mode = 'ok';
    await until(() => r.state.up);
    expect(await r.attempt((c) => c.set('x', 1))).toEqual({ value: 'OK' });
  }, 15_000);

  it('a first answer that is slow because the line is being opened does not count as away', async () => {
    mode = 'slow once';
    const r = await start();
    expect(r.state).toMatchObject({ up: true, problem: null });
    expect(r.state.ms).toBeLessThan(100);
  });

  it('a wrong key: said once, never in the way', async () => {
    const r = await start({ UPSTASH_REDIS_REST_TOKEN: 'wrong' });
    expect(r.state).toMatchObject({ enabled: true, up: false, problem: expect.stringContaining('WRONGPASS') });
    expect((await timed(() => r.cached('k', 3, async () => 1))).ms).toBeLessThan(20);
  });

  it('a spending limit that is reached: it still says PONG, but is left alone', async () => {
    const r = await start();
    mode = 'refuses';
    expect(await r.cached('k', 3, async () => 1)).toBe(1);
    await until(() => !r.state.up);
    await new Promise((x) => setTimeout(x, 2_500));
    expect(r.state.up).toBe(false); // a PONG is not enough
    expect(seen.filter(([c]) => c !== 'PING').length).toBeLessThan(5);
  }, 10_000);

  it('never gets to see an internet address', async () => {
    const r = await start(), name = r.key(`nimbus:line:${r.blind('49.36.12.7')}`);
    expect(name).toMatch(/^live:nimbus:line:[\w-]{22}$/);
    expect(r.blind('49.36.12.7')).toBe(r.blind('49.36.12.7'));
    expect(r.blind('49.36.12.8')).not.toBe(r.blind('49.36.12.7'));
  });

  it('is simply not there when it is not set up', async () => {
    const r = await start({ UPSTASH_REDIS_REST_URL: '' }), compute = vi.fn(async () => 1);
    expect([r.enabled, await r.attempt((c) => c.ping()), await r.cached('k', 3, compute), await r.cached('k', 3, compute), compute.mock.calls.length]).toEqual([false, null, 1, 1, 2]);
  });
});
