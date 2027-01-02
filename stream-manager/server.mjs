// Nimbus stream manager: looks after every player PC in the cluster. Two run, one leads (leader.mjs).
import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Crew, Orders, gate } from './crew.mjs';
import { Kube } from './kube.mjs';
import { whileLeading } from './leader.mjs';
import { Pc } from './pc.mjs';
import { Pool, TIER } from './pool.mjs';

export class ApiError extends Error {
  name = 'ApiError';
}

/** The backend, with every message signed. */
export const backend = (url, secret) => async (path, body) => {
  const text = JSON.stringify(body);
  const sign = createHmac('sha256', secret).update(text).digest('hex');
  let res, answer;
  try {
    res = await fetch(`${url}/v1/infra/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Nimbus-Signature': `sha256=${sign}` }, body: text, signal: AbortSignal.timeout(30_000) });
    answer = await res.text();
  } catch (e) {
    throw new ApiError(`the backend does not answer (${e.cause?.code ?? e.name})`);
  }
  if (!res.ok) throw new ApiError(`${path}: ${res.status} ${answer.slice(0, 200)}`);
  return JSON.parse(answer);
};

export function metrics(pcs, leading, pool = null, crew = null) {
  const states = ['free', 'playing', 'preparing', 'resetting', 'trouble', 'starting'];
  const lines = ['# TYPE nimbuz_manager_leading gauge', `nimbuz_manager_leading ${leading ? 1 : 0}`];
  if (!leading) return lines.join('\n') + '\n';
  const each = (name, type, of) => lines.push(`# TYPE ${name} ${type}`, ...pcs.map((p) => [p, of(p)]).filter(([, v]) => v !== null).map(([p, v]) => `${name}{pc="${p.name}"} ${v}`));
  lines.push('# TYPE nimbuz_pc_state gauge', ...pcs.flatMap((p) => states.map((s) => `nimbuz_pc_state{pc="${p.name}",state="${s}"} ${p.state === s ? 1 : 0}`)));
  each('nimbuz_pc_answered_seconds_ago', 'gauge', (p) => (p.answeredAt ? Math.round((Date.now() - p.answeredAt) / 1000) : null));
  each('nimbuz_pc_reset_seconds', 'gauge', (p) => p.lastResetSeconds);
  each('nimbuz_pc_resets_total', 'counter', (p) => p.resets);
  each('nimbuz_pc_repairs_total', 'counter', (p) => p.repairs);
  each('nimbuz_pc_stores_ready', 'gauge', (p) => (p.state === 'free' ? (p.storesReady ? 1 : 0) : null));
  if (crew) lines.push('# TYPE nimbuz_backend_ok gauge', `nimbuz_backend_ok ${crew.trouble ? 0 : 1}`, '# TYPE nimbuz_stores_ok gauge', `nimbuz_stores_ok ${crew.storesDown?.() ? 0 : 1}`, '# TYPE nimbuz_pcs_ready gauge', `nimbuz_pcs_ready ${pcs.filter((p) => p.state === 'free' && p.takesPlayers()).length}`, ...(crew.lastScan ? ['# TYPE nimbuz_library_scanned_seconds_ago gauge', `nimbuz_library_scanned_seconds_ago ${Math.round((Date.now() - Date.parse(crew.lastScan.at)) / 1000)}`] : []));
  if (pool) {
    lines.push('# TYPE nimbuz_pool_pcs gauge', ...pool.nodes.flatMap((n) => Object.keys(pool.want).map((t) => `nimbuz_pool_pcs{node="${n.name}",tier="${t}"} ${pool.pcs.filter((p) => p.node === n.name && p.tier === t).length}`)));
    lines.push('# TYPE nimbuz_node_ok gauge', ...pool.nodes.map((n) => `nimbuz_node_ok{node="${n.name}"} ${n.ok ? 1 : 0}`));
    lines.push('# TYPE nimbuz_node_free gauge', ...pool.nodes.flatMap((n) => Object.entries(n.free).filter(([k]) => k === 'cpu' || k === 'memory' || k.startsWith('nvidia.com/')).map(([k, v]) => `nimbuz_node_free{node="${n.name}",what="${k}"} ${Math.round(v)}`)));
    lines.push('# TYPE nimbuz_pool_missing gauge', `nimbuz_pool_missing ${pool.short.reduce((sum, s) => sum + s.missing, 0)}`);
    lines.push('# TYPE nimbuz_pool_made_total counter', `nimbuz_pool_made_total ${pool.made}`, '# TYPE nimbuz_pool_removed_total counter', `nimbuz_pool_removed_total ${pool.removed}`);
  }
  return lines.join('\n') + '\n';
}

function load(dir) {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const files = Object.fromEntries(['nimbuz-library.ps1', 'NimbuzSeat.cs', 'SteamOwned.cs'].map((n) => [n, Buffer.concat([bom, readFileSync(join(dir.agent, n))])]));
  if (!dir.engine || !existsSync(dir.engine)) return { files, engine: null };
  const parts = readdirSync(dir.engine).filter((n) => /^stream-host-\d+\.\d+\.\d+\.zip\.\d+$/.test(n)).sort();
  if (!parts.length) return { files, engine: null };
  return { files, engine: { version: /(\d+\.\d+\.\d+)/.exec(parts[0])[1], zip: Buffer.concat(parts.map((n) => readFileSync(join(dir.engine, n)))), updater: readFileSync(join(dir.engine, 'Update-NimbuzHost.ps1')) } };
}

async function main() {
  const env = process.env;
  const me = env.POD_NAME ?? hostname();
  const names = (env.PCS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const log = (...a) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: a.join(' ') }));
  const kube = new Kube({ namespace: env.NAMESPACE ?? 'gaming' });
  const { files, engine } = load({ agent: env.AGENT_DIR ?? '/agent', engine: env.ENGINE_DIR ?? '/engine' });
  const stop = new AbortController();
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => stop.abort());

  let pcs = [];
  let crew = null;
  let pool = null;
  let leading = false;
  createServer((q, r) => {
    const send = (code, type, body) => r.writeHead(code, { 'content-type': type }).end(body);
    if (q.url === '/healthz') return send(stop.signal.aborted ? 503 : 200, 'text/plain', 'ok');
    if (q.url === '/metrics') return send(200, 'text/plain; version=0.0.4', metrics(crew?.list() ?? pcs, leading, pool, crew));
    if (q.url === '/status') return send(200, 'application/json', JSON.stringify({ me, leading, engine: engine?.version ?? null, pool: pool && { nodes: pool.nodes.map((n) => ({ name: n.name, ok: n.ok })), pcs: pool.pcs.map(({ name, tier, node, up }) => ({ name, tier, node, up })), short: pool.short, trouble: pool.trouble || undefined }, library: crew && { changedAt: crew.libraryChangedAt ? new Date(crew.libraryChangedAt).toISOString() : null, lastScan: crew.lastScan, installing: crew.installing ?? false, trouble: crew.trouble || undefined }, pcs: (crew?.list() ?? pcs).map((p) => ({ name: p.name, state: p.state, trouble: p.trouble || undefined, stores: p.storesReady ? undefined : p.cold || 'not open yet', node: p.node ?? undefined, card: p.card ?? undefined, resets: p.resets, repairs: p.repairs, lastResetSeconds: p.lastResetSeconds })) }));
    send(404, 'text/plain', 'no');
  }).listen(Number(env.PORT ?? 8080));

  const api = env.API_URL && env.INVENTORY_SECRET ? backend(env.API_URL, env.INVENTORY_SECRET) : null;
  if (!api && !env.POOL) {
    log('standing by: no backend (API_URL, INVENTORY_SECRET) and no POOL is set, so no PC is touched');
    await new Promise((ok) => stop.signal.addEventListener('abort', ok));
    return process.exit(0);
  }
  log(`${names.length || 'all'} PCs, engine ${engine?.version ?? 'as installed'}, waiting for the lead`);
  await whileLeading(kube, env.LEASE ?? 'nimbuz-stream-manager', me, async (signal) => {
    log('leading');
    leading = true;
    if (env.POOL) pool = new Pool({ kube, want: JSON.parse(env.POOL), nodes: (env.GPU_NODES ?? '').split(',').filter(Boolean), perNode: Number(env.PCS_PER_NODE ?? 20), log });
    if (api) {
      const orders = new Orders(api);
      // a question without news goes together with those of the other PCs
      const ask = (path, body) => (path === 'rigs/launch' && !body.launch && !body.clean ? orders.ask(body.vm) : api(path, body));
      const slot = gate(Number(env.PREPARE_AT_ONCE ?? 6));
      const which = createHash('sha256').update(`${env.API_URL}|${env.INVENTORY_SECRET}`).digest('hex').slice(0, 16);
      // PCS: only these; otherwise every PC of the pool
      const tiers = new Map();
      for (const n of names) tiers.set(n, (await kube.vm(n)).metadata.labels?.[TIER] ?? 'standard');
      crew = new Crew({
        kube, api, log, installers: (env.INSTALLERS ?? '').split(',').map((s) => s.trim()).filter(Boolean), scanEvery: Number(env.SCAN_MINUTES ?? 30) * 60e3,
        names: () => (names.length ? names.map((name) => ({ name, tier: tiers.get(name) })) : (pool?.pcs.filter((p) => !p.lost) ?? [])),
        make: (name) => new Pc({ name, kube, api: ask, files, engine, log, slot, backend: which, scanAfter: Infinity, spread: 60e3, onScan: (pc, r) => crew.scanned(pc, r) }),
      });
    }
    // also with no PC at all the lead lasts until it is lost
    await Promise.all([new Promise((ok) => (signal.aborted ? ok() : signal.addEventListener('abort', ok))), crew?.run(signal), pool?.run(signal)]);
    pool = crew = null;
    leading = false;
  }, stop.signal, log);
  log('no longer leading');
  process.exit(stop.signal.aborted ? 0 : 1); // a fresh start is the cleanest way to wait for the lead again
}

if (import.meta.main) await main();
