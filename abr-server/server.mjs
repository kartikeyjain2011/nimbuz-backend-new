// Nimbus ABR server: one place that knows every stream on a player's internet line. Each PC still reacts by itself within
// milliseconds; this decides what no PC can see. Two run, one leads, and only the leader is "ready", so all reports of a line
// meet in one memory. While nobody leads, every stream carries on with its own control.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { Kube } from './kube.mjs';
import { whileLeading } from './leader.mjs';
import { Lines } from './lines.mjs';

const number = (v, min, max) => (typeof v === 'number' && v >= min && v <= max ? v : NaN);

/** Null when anything is missing or impossible. */
export function read(kind, b) {
  if (!b || typeof b.network !== 'string' || !b.network || b.network.length > 64) return null;
  if (kind === 'start') return Number.isNaN(number(b.ceilingKbps, 1_000, 1_000_000)) ? null : { network: b.network, ceilingKbps: b.ceilingKbps };
  if (typeof b.stream !== 'string' || !b.stream || b.stream.length > 64) return null;
  if (kind === 'gone') return { network: b.network, stream: b.stream };
  const r = { goodputKbps: number(b.goodputKbps, 0, 1_000_000), lossPercent: number(b.lossPercent, 0, 100), targetFps: number(b.targetFps, 1, 500), height: number(b.height, 1, 16_384) };
  return Object.values(r).some(Number.isNaN) ? null : { network: b.network, stream: b.stream, r };
}

export const signed = (secret, text, header) => {
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(text).digest('hex')}`);
  const got = Buffer.from(header ?? '');
  return got.length === want.length && timingSafeEqual(got, want);
};

export const metrics = (n, leading) =>
  [['nimbuz_abr_leading', 'gauge', leading ? 1 : 0], ...(n ? [['nimbuz_abr_streams', 'gauge', n.streams], ['nimbuz_abr_streams_limited', 'gauge', n.streamsLimited], ['nimbuz_abr_streams_lossy', 'gauge', n.streamsLossy], ['nimbuz_abr_lines_shared', 'gauge', n.linesShared], ['nimbuz_abr_goodput_kbps', 'gauge', n.goodputKbps], ['nimbuz_abr_lines_known', 'gauge', n.linesKnown], ['nimbuz_abr_reports_total', 'counter', n.reports], ['nimbuz_abr_cuts_total', 'counter', n.cuts]] : [])]
    .map(([name, type, value]) => `# TYPE ${name} ${type}\n${name} ${value}\n`).join('');

export function serve({ secret, state, now = Date.now }) {
  return createServer((q, s) => {
    const send = (code, body, type = 'application/json') => s.writeHead(code, { 'content-type': type }).end(typeof body === 'string' ? body : JSON.stringify(body));
    if (q.url === '/healthz') return send(200, 'ok', 'text/plain');
    if (q.url === '/readyz') return send(state.lines ? 200 : 503, state.lines ? 'leading' : 'waiting', 'text/plain');
    if (q.url === '/metrics') return send(200, metrics(state.lines?.numbers(now()), !!state.lines), 'text/plain; version=0.0.4');
    const kind = q.method === 'POST' && /^\/v1\/(report|start|gone)$/.exec(q.url)?.[1];
    if (!kind) return send(404, { error: 'not found' });
    const parts = [];
    let size = 0;
    q.on('data', (d) => ((size += d.length) > 4096 ? q.destroy() : parts.push(d)));
    q.on('end', () => {
      const text = Buffer.concat(parts);
      if (!signed(secret, text, q.headers['x-nimbus-signature'])) return send(401, { error: 'not signed' });
      if (!state.lines) return send(503, { error: 'not leading' });
      let body;
      try { body = read(kind, JSON.parse(text.toString())); } catch { body = null; }
      if (!body) return send(400, { error: 'not a report' });
      if (kind === 'start') return send(200, { startKbps: state.lines.start(body.network, body.ceilingKbps, now()) });
      if (kind === 'gone') return state.lines.gone(body.network, body.stream), send(200, {});
      send(200, { share: state.lines.report(body.network, body.stream, body.r, now()) });
    });
  });
}

async function main() {
  const env = process.env;
  const log = (...a) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: a.join(' ') }));
  if (!env.ABR_SECRET || env.ABR_SECRET.length < 32) throw new Error('ABR_SECRET is missing or too short');
  const stop = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => stop.abort());
  const state = { lines: null };
  serve({ secret: env.ABR_SECRET, state }).listen(Number(env.PORT ?? 8080));
  await whileLeading(new Kube({ namespace: env.NAMESPACE ?? 'gaming' }), env.LEASE ?? 'nimbuz-abr-server', env.POD_NAME ?? hostname(), async (signal) => {
    state.lines = new Lines(env.ABR_SECRET);
    log('leading');
    await new Promise((ok) => (signal.aborted ? ok() : signal.addEventListener('abort', ok)));
    state.lines = null;
  }, stop.signal, log);
  log('no longer leading');
  process.exit(stop.signal.aborted ? 0 : 1);
}

if (import.meta.main) await main();
