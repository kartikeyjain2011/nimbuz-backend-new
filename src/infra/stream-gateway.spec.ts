import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { lastWords, requestForPc, StreamGatewayService, wantedPc } from './stream-gateway.service';

const PASS = { sid: 's', uid: 'u', vm: 'pc-1' };

describe('the door to the PCs', () => {
  it('knows which PC is meant', () => {
    expect(wantedPc('/v1/stream/pc-standard-1?token=a.b')).toEqual({ vm: 'pc-standard-1', token: 'a.b' });
    for (const bad of [undefined, '/', '/v1/stream/pc-1', '/v1/stream/?token=x', '/v1/stream/a/b?token=x', '/v1/stream/..%2f?token=x', '/v1/stream/PC?token=x', `/v1/stream/pc?token=${'x'.repeat(5000)}`, '//:?token=x']) expect(wantedPc(bad)).toBeNull();
  });

  it('passes on only what the PC needs', () => {
    const text = requestForPc({ headers: { 'sec-websocket-key': 'k', cookie: 'secret', authorization: 'Bearer x', 'user-agent': 'a\r\nX-Evil: 1' } }, '10.0.0.1', 'a b&c');
    expect(text).toContain('GET /ws?token=a%20b%26c HTTP/1.1\r\nHost: 10.0.0.1:8443\r\n');
    expect(text).toContain('sec-websocket-key: k');
    expect(text).not.toMatch(/cookie|authorization|Evil/i);
  });

  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));
  const listen = (s: Server, port = 0, host = '127.0.0.1') => new Promise<number>((ok, no) => (servers.push(s), s.once('error', no), s.listen(port, host, () => ok((s.address() as AddressInfo).port))));

  /** The gateway in front of a PC (127.0.0.1:8443) that greets and sends everything back. */
  async function door(o: { good?: boolean; rig?: object | null; pc?: boolean; ended?: () => string | null } = {}) {
    let asked = '';
    if (o.pc !== false) {
      const pc = createServer();
      pc.on('upgrade', (req, s) => {
        asked = req.url!;
        s.on('error', () => {});
        s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
        s.write(Buffer.from([0x81, 5, ...Buffer.from('hello')]));
        s.on('data', (d: Buffer) => { // unmask one short text frame and send it back
          const n = d[1] & 127, mask = d.subarray(2, 6);
          if ((d[0] & 15) === 8) return s.end();
          if ((d[0] & 15) === 1) s.write(Buffer.from([0x81, n, ...d.subarray(6, 6 + n).map((b, i) => b ^ mask[i % 4])]));
        });
      });
      await listen(pc, 8443);
    }
    const api = createServer((_q, r) => r.end('api'));
    const rig = o.rig === undefined ? { publicIp: '127.0.0.1', sessionId: 's', provider: 'managed' } : o.rig;
    const seen: unknown[][] = [];
    const gateway = new StreamGatewayService({ httpAdapter: { getHttpServer: () => api } } as never, { check: async () => (o.good === false ? null : PASS) } as never, { rig: { findUnique: async () => rig }, playSession: { findMany: async () => (o.ended?.() ? [{ id: 's', endReason: o.ended() }] : []) } } as never, { get: () => 'https://play.test' } as never, { session: async (...who: unknown[]) => void seen.push(who) } as never);
    gateway.onApplicationBootstrap();
    return { seen, port: await listen(api), gateway, asked: () => asked };
  }
  const talk = (port: number, vm = 'pc-1', headers: Record<string, string> = { origin: 'https://play.test' }) =>
    new Promise<string[]>((ok) => {
      const got: string[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/stream/${vm}?token=t`, { headers } as never);
      ws.onmessage = (e) => (got.push(String(e.data)), got.length === 1 ? ws.send('ping') : ws.close());
      ws.onclose = () => ok(got);
      ws.onerror = () => ok(got);
    });

  it('lets the player of the session through, both ways', async () => {
    const d = await door();
    expect(await talk(d.port)).toEqual(['hello', 'ping']);
    expect(d.asked()).toBe('/ws?token=t');
    // from where the picture goes, for the admins; nothing waits for it
    expect(d.seen).toEqual([['stream', PASS.uid, PASS.sid, expect.objectContaining({ ip: '127.0.0.1' })]]);
  });

  it('refuses everyone else', async () => {
    expect(await talk((await door({ good: false, pc: false })).port)).toEqual([]);
    const d = await door();
    expect(await talk(d.port, 'pc-2')).toEqual([]);
    expect(await talk(d.port, 'pc-1', { origin: 'https://evil.test' })).toEqual([]);
    expect(d.asked()).toBe('');
  });

  it('never opens a PC that belongs to another session, or that is not ours to open', async () => {
    for (const rig of [null, { publicIp: '127.0.0.1', sessionId: 'other', provider: 'managed' }, { publicIp: null, sessionId: 's', provider: 'managed' }, { publicIp: '127.0.0.1', sessionId: 's', provider: 'fixed' }])
      expect(await talk((await door({ rig, pc: false })).port)).toEqual([]);
  });

  it('tells the page at once that its session is over, and closes', async () => {
    let ended: string | null = null, at = 0;
    const d = await door({ ended: () => ended });
    const heard = await new Promise<{ messages: string[]; code: number; ms: number }>((ok) => {
      const messages: string[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${d.port}/v1/stream/pc-1?token=t`, { headers: { origin: 'https://play.test' } } as never);
      ws.onmessage = (e) => (messages.push(String(e.data)), messages.length === 1 && ((ended = 'game_closed'), (at = Date.now())));
      ws.onclose = (e) => ok({ messages, code: e.code, ms: Date.now() - at });
    });
    d.gateway.beforeApplicationShutdown();
    expect(heard.messages).toEqual(['hello', '{"type":"session-ended","reason":"game_closed"}']);
    expect(heard.code).toBe(1000);
    expect(heard.ms).toBeLessThan(1500);
    expect(() => lastWords({ x: 'y'.repeat(200) })).toThrow(/short/);
  });

  it('says so when the PC does not answer, and closes when the API stops', async () => {
    expect(await talk((await door({ pc: false })).port)).toEqual([]);
    const d = await door();
    const closed = new Promise<void>((ok) => {
      const ws = new WebSocket(`ws://127.0.0.1:${d.port}/v1/stream/pc-1?token=t`, { headers: { origin: 'https://play.test' } } as never);
      ws.onmessage = () => d.gateway.beforeApplicationShutdown();
      ws.onclose = () => ok();
    });
    await closed;
  });
});
