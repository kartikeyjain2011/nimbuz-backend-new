import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { Registry } from 'prom-client';
import { TrafficService } from './traffic.service';

/**
 * The SQL against a slow version anyone can check by reading it, on random people. Empties the database it is given:
 * TRAFFIC_TEST_DATABASE_URL, a migrated one of its own (as its owner) whose name contains "test".
 */
const url = process.env.TRAFFIC_TEST_DATABASE_URL;
const IST = 5.5 * 3_600_000, H = 3_600_000, D = 24 * H;
const at = (s: string) => new Date(`${s}+05:30`).getTime();
const pick = <T>(a: readonly T[]) => a[Math.floor(Math.random() * a.length)];

type Entry = { id: string; user: string; region: string; plan: string; game: string; created: number; ready: number | null; ended: number | null; reason: string | null };
type Session = { id: string; entry: string; user: string; region: string; plan: string; game: string; started: number; running: number | null; until: number | null; ended: number | null; reason: string | null };
type World = { entries: Entry[]; sessions: Session[]; events: { type: string; user: string; at: number; region: string | null; plan: string | null; game: string | null }[]; rigs: { name: string; region: string; from: number; until: number | null }[]; users: { id: string; test: boolean; created: number }[] };

/* ---------- the slow version ---------- */

/** Start of the India-time hour, day, week (Monday) or month a moment is in, and of the next one. */
function periodAt(unit: string, t: number): [number, number] {
  const d = new Date(t + IST), day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (unit === 'hour') { const h = Math.floor((t + IST) / H) * H - IST; return [h, h + H]; }
  if (unit === 'day') return [day - IST, day + D - IST];
  if (unit === 'week') { const m = day - ((d.getUTCDay() + 6) % 7) * D; return [m - IST, m + 7 * D - IST]; }
  return [Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - IST, Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - IST];
}
/** The most different names present at one moment. It can only go up when somebody arrives, so those moments are enough. */
function most(stays: { who: string; from: number; to: number }[], a: number, b: number) {
  let n = 0, when: number | null = null;
  const moments = [...new Set(stays.filter((s) => s.from < b && s.to > a).map((s) => Math.max(s.from, a)))].sort((x, y) => x - y);
  for (const t of moments) { const here = new Set(stays.filter((s) => s.from <= t && t < s.to).map((s) => s.who)).size; if (here > n) [n, when] = [here, t]; }
  return { n, when };
}
/** Seconds covered per name, a name with two stays at once counting once: looked at piece by piece between all edges. */
function covered(stays: { who: string; from: number; to: number }[], a: number, b: number) {
  let total = 0;
  for (const who of new Set(stays.map((s) => s.who))) {
    const mine = stays.filter((s) => s.who === who).map((s) => [Math.max(s.from, a), Math.min(s.to, b)]).filter(([x, y]) => x < y);
    const edges = [...new Set(mine.flat())].sort((x, y) => x - y);
    for (let i = 0; i + 1 < edges.length; i++) if (mine.some(([x, y]) => x <= edges[i] && y >= edges[i + 1])) total += edges[i + 1] - edges[i];
  }
  return total / 1000;
}
const quantile = (v: number[], q: number) => { const s = [...v].sort((x, y) => x - y), i = (s.length - 1) * q; return s.length ? s[Math.floor(i)] + (s[Math.ceil(i)] - s[Math.floor(i)]) * (i - Math.floor(i)) : null; };

function slowly(w: World, unit: string, a: number, b: number, dimension: string, value: string, now: number, firstHour: number) {
  const real = new Set(w.users.filter((u) => !u.test).map((u) => u.id)), fits = (x: { user: string; region: string | null; plan: string | null; game: string | null }) => real.has(x.user) && (dimension === 'all' || x[dimension as 'region'] === value);
  const E = w.entries.filter(fits).filter((e) => e.created < now), S = w.sessions.filter(fits).filter((s) => s.started < now), end = Math.min(b, now), inside = (t: number | null): t is number => t !== null && t >= a && t < b && t <= now;
  const waiting = E.map((e) => ({ who: e.user, from: e.created, to: e.ready ?? e.ended ?? now }));
  const called = E.filter((e) => e.ready !== null).map((e) => ({ who: e.user, place: e.id, from: e.ready!, to: e.ended ?? now }));
  const inSession = S.map((s) => ({ who: s.user, place: s.entry, from: s.started, to: s.ended ?? now }));
  const playing = S.filter((s) => s.running !== null).map((s) => ({ who: s.user, from: s.running!, to: s.until ?? s.ended ?? now }));
  const online = [...waiting, ...called, ...inSession], machines = [...called, ...inSession].map((m) => ({ ...m, who: m.place }));
  const there = w.rigs.filter((r) => dimension === 'all' || (dimension === 'region' && r.region === value)).map((r) => ({ who: r.name, from: Math.max(r.from, firstHour), to: r.until ?? now })).filter((r) => r.from < r.to); // the history starts with the first person
  const during = (l: { who: string; from: number; to: number }[]) => new Set(l.filter((s) => Math.max(s.from, a) < Math.min(s.to, end)).map((s) => s.who));
  const events = w.events.filter(fits).filter((e) => inside(e.at)), signUps = w.users.filter((u) => real.has(u.id) && inside(u.created));
  const users = new Set([...during(online), ...during(playing), ...events.map((e) => e.user), ...(dimension === 'all' ? signUps.map((u) => u.id) : [])]), players = during(playing);
  const first = (u: string) => Math.min(...w.sessions.filter((s) => s.user === u && s.running !== null).map((s) => s.running!));
  const waits = E.filter((e) => inside(e.ready)).map((e) => (e.ready! - e.created) / 1000), hasMachines = dimension === 'all' || dimension === 'region';
  const [o, p, q, m, t] = [online, playing, waiting, machines, there].map((l) => most(l, a, end));
  return {
    complete: b <= now, peakOnline: o.n, peakOnlineAt: o.when, peakPlaying: p.n, peakPlayingAt: p.when, peakWaiting: q.n, peakWaitingAt: q.when, peakMachines: m.n, peakMachinesAt: m.when,
    machinesMost: hasMachines && t.n ? t.n : null, machineSeconds: covered(machines, a, end), machineSecondsAvailable: hasMachines && t.n ? covered(there, a, end) : null,
    users: users.size, players: players.size, newPlayers: [...players].filter((u) => first(u) >= a).length, signUps: dimension === 'all' ? signUps.length : null, playedSeconds: covered(playing, a, end),
    joins: E.filter((e) => inside(e.created)).length, starts: S.filter((s) => inside(s.started)).length, plays: S.filter((s) => inside(s.running)).length, failed: S.filter((s) => inside(s.ended) && ['boot_failed', 'rig_lost'].includes(s.reason!)).length,
    refused: events.filter((e) => e.type === 'queue.refused').length, leftWaiting: E.filter((e) => inside(e.ended) && e.ready === null && ['left', 'away'].includes(e.reason!)).length, missedTurn: E.filter((e) => inside(e.ended) && e.reason === 'not_started').length,
    called: waits.length, waitMedian: quantile(waits, 0.5), waitP90: quantile(waits, 0.9), waitLongest: waits.length ? Math.max(...waits) : null,
  };
}

/* ---------- random people ---------- */

const REGIONS = ['mumbai', 'dubai'], PLANS = ['standard', 'performance'], GAMES = ['g1', 'g2', 'g3'];
/** Mostly on a coarse grid that contains the India-time hour, day, week and month edges, so that many things happen at the same moment. */
function world(from: number, to: number, now: number, people: number, visits: number): World {
  const step = 15 * 60_000, fine = () => (Math.random() < 0.25 ? Math.floor(Math.random() * step) : 0);
  const near = (t: number, max: number) => t + Math.floor((Math.random() * max) / step) * step + fine();
  const users = Array.from({ length: people }, (_, i) => ({ id: `u${i}`, test: i % 7 === 6, created: near(from, to - from) }));
  const w: World = { users, entries: [], sessions: [], events: [], rigs: [] };
  for (let i = 0; i < visits; i++) {
    const who = { user: pick(users).id, region: pick(REGIONS), plan: pick(PLANS), game: pick(GAMES) }, id = `v${i}`, created = near(from, to - from), fate = Math.random();
    const cut = (t: number | null) => (t !== null && t > now ? null : t); // hasn't happened yet
    if (created > now) continue;
    if (fate < 0.12) { const ended = cut(near(created, 2 * H)); w.entries.push({ id, ...who, created, ready: null, ended, reason: ended === null ? null : pick(['left', 'away', 'switched']) }); continue; }
    const ready = cut(near(created, pick([0, H, 5 * H])));
    if (fate < 0.18 || ready === null) { const ended = ready === null ? null : cut(ready + 120_000); w.entries.push({ id, ...who, created, ready, ended, reason: ended === null ? null : 'not_started' }); continue; }
    const started = cut(ready + pick([0, 5_000, 60_000]));
    w.entries.push({ id, ...who, created, ready, ended: started, reason: started === null ? null : 'started' });
    if (started === null) continue;
    const running = fate < 0.24 ? null : cut(started + pick([0, 30_000, step])), ended = cut(near((running ?? started) + (Math.random() < 0.1 ? 0 : 60_000), pick([H, 4 * H, 30 * H])));
    const until = running === null || ended === null ? null : Math.random() < 0.3 ? Math.max(running, ended - 120_000) : ended;
    w.sessions.push({ id: `s${i}`, entry: id, ...who, started, running, until, ended, reason: ended === null ? null : running === null ? 'boot_failed' : pick(['user', 'user', 'disconnected', 'rig_lost']) });
  }
  // at most one open place and one open session per person, as in the real tables
  const openPlace = new Set<string>(), openSession = new Set<string>();
  w.entries = w.entries.filter((e) => e.ended !== null || (!openPlace.has(e.user) && openPlace.add(e.user)));
  w.sessions = w.sessions.filter((s) => s.ended !== null || (!openSession.has(s.user) && openSession.add(s.user)));
  for (let i = 0; i < visits / 6; i++) { const refused = Math.random() < 0.4, t = near(from, to - from); if (t <= now) w.events.push({ type: refused ? 'queue.refused' : 'auth.login', user: pick(users).id, at: t, region: refused ? pick(REGIONS) : null, plan: refused ? pick(PLANS) : null, game: refused ? pick(GAMES) : null }); }
  for (let i = 0; i < 9; i++) { const a = near(from - D, to - from), until = Math.random() < 0.3 ? null : near(a, 3 * D); if (a < now) w.rigs.push({ name: `r${i}`, region: pick(REGIONS), from: a, until: until !== null && until > now ? null : until }); }
  return w;
}

/** As the real tables have it: nobody is in two places at once. (The other test has them overlap on purpose.) */
function oneAtATime(w: World): World {
  const until = new Map<string, number>(), keep = new Set<string>();
  for (const e of [...w.entries].sort((a, b) => a.created - b.created)) {
    const s = w.sessions.find((x) => x.entry === e.id), end = s ? (s.ended ?? Infinity) : (e.ended ?? Infinity);
    if (e.created < (until.get(e.user) ?? -Infinity) || (e.reason === 'started' && !s)) continue;
    until.set(e.user, end);
    keep.add(e.id);
  }
  return { ...w, entries: w.entries.filter((e) => keep.has(e.id)), sessions: w.sessions.filter((s) => keep.has(s.entry)) };
}

describe.skipIf(!url)('traffic, against a slow version', () => {
  let db: Client, prisma: PrismaClient, traffic: TrafficService;
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  const insert = async (table: string, rows: Record<string, unknown>[]) => { if (rows.length) await db.query(`INSERT INTO "${table}" SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1) `, [JSON.stringify(rows)]); };
  const service = (settings: Record<string, string> = {}) => new TrafficService({ get: (k: string) => ({ TRAFFIC_EVERY_SECONDS: '0', NIMBUS_ENVIRONMENT: 'local', ...settings })[k] } as never, prisma as never, { registry: new Registry() } as never);

  beforeAll(async () => {
    if (!/test/.test(new URL(url!).pathname)) throw new Error('TRAFFIC_TEST_DATABASE_URL must be a test database: this empties it');
    db = new Client({ connectionString: url });
    await db.connect();
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    traffic = service();
  });
  afterAll(async () => { await prisma.$disconnect(); await db.end(); });

  async function fill(w: World) {
    await db.query('BEGIN; ALTER TABLE "PlayEvent" DISABLE TRIGGER USER; TRUNCATE "Rig","RigShift","TrafficPeriod","TrafficState","PlayEvent","QueueEntry","PlaySession","TrialPass","User" CASCADE; ALTER TABLE "PlayEvent" ENABLE TRIGGER USER; COMMIT');
    for (const r of REGIONS) await db.query(`INSERT INTO "Region"(id,name,country) VALUES($1,$1,'IN') ON CONFLICT DO NOTHING`, [r]);
    for (const g of GAMES) await db.query(`INSERT INTO "Game"(slug,title,"updatedAt") VALUES($1,$1,now()) ON CONFLICT DO NOTHING`, [g]);
    await insert('User', w.users.map((u) => ({ id: u.id, email: u.test ? `${u.id}+clerk_test@x.com` : `${u.id}@x.com`, isTest: false, createdAt: iso(u.created), updatedAt: iso(u.created) })));
    await write(w);
  }
  async function write(w: World) {
    const base = (x: { user: string; region: string; plan: string; game: string }) => ({ userId: x.user, regionId: x.region, plan: x.plan, gameSlug: x.game });
    await db.query('BEGIN; DELETE FROM "PlaySession"; DELETE FROM "QueueEntry"; DELETE FROM "RigShift"');
    await insert('QueueEntry', w.entries.map((e) => ({ id: e.id, ...base(e), priority: 0, kind: 'main', status: e.ended === null ? (e.ready === null ? 'waiting' : 'ready') : e.reason === 'started' ? 'started' : e.reason === 'not_started' || e.reason === 'away' ? 'expired' : 'cancelled', createdAt: iso(e.created), queuedAt: iso(e.created), lastSeenAt: iso(e.created), updatedAt: iso(e.created), readyAt: iso(e.ready), readyExpiresAt: iso(e.ready === null ? null : e.ready + 120_000), endedAt: iso(e.ended), endReason: e.reason })));
    await insert('PlaySession', w.sessions.map((s) => ({ id: s.id, queueEntryId: s.entry, ...base(s), status: s.ended === null ? (s.running === null ? 'starting' : 'running') : 'ended', vmName: s.id, bootAttempts: 1, startedAt: iso(s.started), bootAt: iso(s.started), rigReadyAt: iso(s.running), runningAt: iso(s.running), lastSeenAt: iso(s.running), playedUntil: iso(s.until), endedAt: iso(s.ended), endReason: s.reason, updatedAt: iso(s.started) })));
    await insert('RigShift', w.rigs.map((r, i) => ({ id: 1_000_000 + i, rigName: r.name, regionId: r.region, tier: 'performance', provider: 'fixed', from: iso(r.from), until: iso(r.until) })));
    await db.query('COMMIT');
    const have = new Set((await db.query('SELECT "sourceId" FROM "PlayEvent"')).rows.map((r) => r.sourceId));
    for (const [i, e] of w.events.entries()) if (!have.has(`t${i}`)) await db.query('INSERT INTO "PlayEvent"("type","userId","regionId","gameSlug","data","at","sourceId") VALUES($1,$2,$3,$4,$5,$6,$7)', [e.type, e.user, e.region, e.game, { plan: e.plan }, iso(e.at), `t${i}`]);
  }
  const stored = async () => (await db.query('SELECT * FROM "TrafficPeriod" ORDER BY "unit","dimension","value","start"')).rows;

  function compare(rows: Record<string, unknown>[], w: World, now: number) {
    let numbers = 0;
    const firstHour = Math.min(...rows.filter((r) => r.unit === 'hour').map((r) => +(r.start as Date)));
    for (const r of rows) {
      const [a, b] = [+(r.start as Date), +(r.end as Date)], where = `${r.unit as string} ${iso(a)} ${r.dimension as string}=${r.value as string}`;
      expect([a, b], where).toEqual(periodAt(r.unit as string, a));
      const slow = slowly(w, r.unit as string, a, b, r.dimension as string, r.value as string, now, firstHour);
      for (const [k, want] of Object.entries(slow)) {
        const got = k.endsWith('At') && r[k] ? +(r[k] as Date) : r[k];
        if (typeof want === 'number' && !Number.isInteger(want)) expect(got as number, `${where} ${k}`).toBeCloseTo(want, 3);
        else if (typeof want === 'number' && typeof got === 'number') expect(Math.abs(got - want), `${where} ${k}: ${got} instead of ${want}`).toBeLessThan(0.001);
        else expect(got, `${where} ${k}`).toBe(want);
        numbers++;
      }
    }
    return numbers;
  }

  it('gives the same numbers for random people, across an India-time week and month edge', async () => {
    let numbers = 0, rows = 0;
    for (let round = 0; round < Number(process.env.TRAFFIC_ROUNDS ?? 6); round++) {
      const from = at('2026-11-29T18:00:00'), now = at(pick(['2026-12-02T09:20:00', '2026-12-01T00:00:00', '2026-11-30T23:59:59.999', '2026-12-01T06:30:00']));
      const w = world(from, at('2026-12-02T12:00:00'), now, 25, 140);
      await fill(w);
      await traffic.refresh({ all: true, now: new Date(now) });
      const all = await stored();
      numbers += compare(all, w, now);
      rows += all.length;
      // every hour from the first one on has a row, also the empty ones
      const hours = all.filter((r) => r.unit === 'hour' && r.dimension === 'all'), firstHour = +hours[0].start;
      expect(hours.length).toBe(Math.floor((now - firstHour) / H) + 1);
    }
    console.log(`${numbers} numbers in ${rows} rows are the same`);
  }, 240_000);

  it('step by step gives the same as all at once, also with two processes at it', async () => {
    const from = at('2026-11-30T20:00:00'), last = at('2026-12-01T09:00:00'), w = oneAtATime(world(from, last, last, 20, 160)), other = service();
    const asOf = (now: number): World => ({
      ...w,
      entries: w.entries.filter((e) => e.created <= now).map((e) => ({ ...e, ready: e.ready !== null && e.ready <= now ? e.ready : null, ...(e.ended === null || e.ended > now ? { ended: null, reason: null } : {}) })),
      sessions: w.sessions.filter((s) => s.started <= now).map((s) => ({ ...s, running: s.running !== null && s.running <= now ? s.running : null, ...(s.ended === null || s.ended > now ? { ended: null, until: null, reason: null } : {}) })),
      events: w.events.map((e) => (e.at <= now ? e : { ...e, at: e.at })).filter((e) => e.at <= now),
    });
    w.events = w.events.sort((a, b) => a.at - b.at);
    await fill({ ...w, entries: [], sessions: [], events: [] });
    let skipped = 0;
    for (let now = from; now <= last; now += 11 * 60_000) {
      await write(asOf(now));
      const done = await Promise.all([traffic.refresh({ now: new Date(now) }), other.refresh({ now: new Date(now) })]);
      skipped += done.filter((d) => d === null).length;
    }
    await write(w);
    await traffic.refresh({ now: new Date(last) });
    await traffic.refresh({ now: new Date(last + 10 * 60_000) }); // weeks and months are done every ten minutes
    const stepwise = await stored();
    await traffic.refresh({ all: true, now: new Date(last + 10 * 60_000) });
    const plain = (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, computedAt: null }));
    expect(plain(stepwise)).toEqual(plain(await stored()));
    expect(compare(stepwise, w, last + 10 * 60_000)).toBeGreaterThan(500);
    console.log(`two processes: ${skipped} times one left it to the other`);
  }, 240_000);

  it('keeps test players out, and lets them in only when asked to', async () => {
    const from = at('2026-12-10T10:00:00'), base = { region: 'mumbai', plan: 'standard', game: 'g1', reason: 'started' };
    await fill({ users: [{ id: 'real', test: false, created: from }, { id: 'fake', test: true, created: from }], events: [], rigs: [], entries: ['real', 'fake'].map((user) => ({ ...base, id: `e_${user}`, user, created: from, ready: from, ended: from })), sessions: ['real', 'fake'].map((user) => ({ ...base, id: `s_${user}`, entry: `e_${user}`, user, started: from, running: from, until: from + H, ended: from + H, reason: 'user' })) });
    const peak = async () => (await stored()).find((r) => r.unit === 'day' && r.dimension === 'all')!.peakPlaying;
    await traffic.refresh({ all: true, now: new Date(from + 2 * H) });
    expect(await peak()).toBe(1);
    await service({ TRAFFIC_INCLUDE_TEST: 'true' }).refresh({ all: true, now: new Date(from + 2 * H) });
    expect(await peak()).toBe(2);
  });

  it('notes when a machine comes and goes', async () => {
    await fill({ users: [], entries: [], sessions: [], events: [], rigs: [] });
    const shifts = async () => (await db.query('SELECT "regionId", "until" IS NULL AS open FROM "RigShift" ORDER BY id')).rows.map((r) => `${r.regionId}${r.open ? ' open' : ''}`);
    await db.query(`INSERT INTO "Rig"("name","regionId","tier","provider","status") VALUES('m1','mumbai','performance','fixed','free'),('m2','mumbai','standard','kubevirt','offline')`);
    expect(await shifts()).toEqual(['mumbai open']);
    await db.query(`UPDATE "Rig" SET "status"='held' WHERE "name"='m1'`); // in use is still there
    expect(await shifts()).toEqual(['mumbai open']);
    await db.query(`UPDATE "Rig" SET "status"='offline' WHERE "name"='m1'; UPDATE "Rig" SET "status"='free' WHERE "name"='m1'; UPDATE "Rig" SET "regionId"='dubai' WHERE "name"='m1'`);
    expect(await shifts()).toEqual(['mumbai', 'mumbai', 'dubai open']);
    await db.query(`DELETE FROM "Rig" WHERE "name"='m1'`);
    expect(await shifts()).toEqual(['mumbai', 'mumbai', 'dubai']);
  });
});
