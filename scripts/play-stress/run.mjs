// A storm on the queue and the sessions: many made-up players join, reload, start, play, leave, vanish and crash at the
// same time on two API processes, one of which is killed half way. Afterwards the event log is replayed and every row is
// checked: no machine given out twice, nobody in two places, priority kept, every trial pass and every minute accounted for.
//
//   npm run build
//   DATABASE_URL=postgresql://…/something_test node scripts/play-stress/run.mjs [--players 90] [--seconds 80]
//
// It EMPTIES the tables it uses, so it refuses any database without "test" in its name. Kafka (KAFKA_*), Redis
// (UPSTASH_*) and a pooled DATABASE_URL (with DIRECT_DATABASE_URL for the checks) are used when they are set.
import { spawn } from 'node:child_process';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join as path } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : Number(process.argv[i + 1]); };
const PLAYERS = arg('players', 90), SECONDS = arg('seconds', 80), RUN = Date.now();
const GROUPS = { play: `stress-play-${RUN}`, check: `stress-check-${RUN}` };
const url = process.env.DATABASE_URL, direct = process.env.DIRECT_DATABASE_URL ?? url;
for (const u of [url, direct]) if (!/test/.test(new URL(u ?? 'x://x/none').pathname)) throw new Error('DATABASE_URL must be a test database (its name has to contain "test"): this empties tables');

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = path(HERE, '../..'), TMP = mkdtempSync(path(tmpdir(), 'play-stress-'));
const RIGS = { mumbai: { standard: 2, performance: 3 }, dubai: { standard: 1, performance: 1 } }, CAPACITY = { mumbai: 4, dubai: 10 }, MAX_TRIALS = 2;
// --slow 3 = every time limit three times as long: for a database that is far away
const SLOW = arg('slow', 1), T = Object.fromEntries(Object.entries({ hold: 2, present: 3, drop: 6, connect: 3, grace: 3 }).map(([k, v]) => [k, v * SLOW]));
const PORTS = (process.env.STRESS_PORTS ?? '4131,4132').split(',').map(Number), ORIGIN = 'http://localhost:3131';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (a) => a[Math.floor(Math.random() * a.length)], chance = (p) => Math.random() < p;

// ── tokens: signed for real with a key made for this run; clerk-stub.mjs serves the public half ──
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWKS = path(TMP, 'jwks.json');
writeFileSync(JWKS, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'stress', alg: 'RS256', use: 'sig' }] }));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (sub) => {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'stress' })}.${b64({ sub, sid: 'sess_' + sub, azp: ORIGIN, iss: 'https://clerk.stress.test', iat: now - 5, nbf: now - 5, exp: now + 7200 })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url')}`;
};

// ── API processes ──
const alive = new Map();
process.on('exit', () => alive.forEach((p) => p.kill('SIGKILL')));
const passOn = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(KAFKA_|UPSTASH_|PATH$|HOME$)/.test(k)));
async function api(port) {
  const log = openSync(path(TMP, `api-${port}.log`), 'a');
  const env = {
    ...passOn, NODE_ENV: 'development', PORT: port, CORS_ORIGINS: ORIGIN, DATABASE_URL: url, STRESS_JWKS: JWKS, MAIL_TRANSPORT: 'log', RATE_LIMIT_PER_MINUTE: 1e7,
    CLERK_SECRET_KEY: 'sk_test_stress', CLERK_PUBLISHABLE_KEY: 'pk_test_c3RyZXNzLmNsZXJrLmFjY291bnRzLmRldiQ', STREAM_TOKEN_SECRET: 's'.repeat(40), INVENTORY_SECRET: 'i'.repeat(40), RAZORPAY_KEY_ID: 'x', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: 'x',
    // this run checks who gets a machine; with three games for everyone, players would mostly wait for a game instead
    ONE_PLAYER_PER_GAME: 'false',
    SIMULATED_RIGS: JSON.stringify(RIGS), TRIAL_MAX_CONCURRENT: MAX_TRIALS, PLAY_TICK_MS: 500 * SLOW, ...(process.env.DB_POOL_MAX && { DB_POOL_MAX: process.env.DB_POOL_MAX }), ACTIVITY_INTERVAL_MS: 300, TRAFFIC_EVERY_SECONDS: 1, TRAFFIC_INCLUDE_TEST: 'true',
    QUEUE_READY_SECONDS: T.hold, QUEUE_PRESENT_SECONDS: T.present, QUEUE_AWAY_SECONDS: T.drop, SESSION_CONNECT_SECONDS: T.connect, SESSION_GRACE_SECONDS: T.grace,
    // The API also reads the .env in this folder. None of it may reach this run: no real machine, no Kafka or Redis unless
    // it was asked for, and never the consumer groups or Redis names of an API that is in use.
    FIXED_RIG: '', SESSION_ENV_PUSH: '', K8S_API_URL: '', K8S_TOKEN: '', KAFKA_BROKERS: process.env.KAFKA_BROKERS ?? '', UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL ?? '',
    SERVICE_CHECKS: 'false', // no comparing with Razorpay and Clerk: here they are made up
    KAFKA_ACTIVITY_GROUP_ID: GROUPS.play, REDIS_KEY_PREFIX: `stress-${RUN}:`,
  };
  const p = spawn(process.execPath, ['--import', path(HERE, 'clerk-stub.mjs'), 'dist/main.js'], { cwd: ROOT, env, stdio: ['ignore', log, log] });
  alive.set(port, p);
  p.once('exit', () => alive.get(port) === p && alive.delete(port));
  for (let i = 0; i < 600; i++) { // joining a real Kafka cluster takes a while
    if (p.exitCode !== null) throw new Error('API stopped:\n' + readFileSync(path(TMP, `api-${port}.log`), 'utf8').slice(-2000));
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) {
      if (/One fixed machine/.test(readFileSync(path(TMP, `api-${port}.log`), 'utf8'))) throw new Error('refusing to run: this API would hand out a real machine (FIXED_RIG)');
      return p;
    }
    await sleep(100);
  }
  throw new Error('API did not start');
}
const answers = {}, broken = [];
async function call(p, method, route, body, port = pick(PORTS)) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1${route}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${p.token}` }, body: body && JSON.stringify(body) });
      const text = await res.text(), json = text ? JSON.parse(text) : null;
      const key = `${res.status}${json?.code ? ' ' + json.code : ''}`;
      answers[key] = (answers[key] ?? 0) + 1;
      if (res.status >= 500 && json?.code !== 'NO_MACHINES') broken.push(`${method} ${route.replace(/[\w-]{20,}/, ':id')} ${res.status} ${text.slice(0, 200)}`);
      return { status: res.status, json };
    } catch { port = PORTS[(PORTS.indexOf(port) + 1) % 2]; await sleep(50); } // that process is down: the other one takes over
  }
  throw new Error('no API process answers');
}

// ── data ──
pg.types.setTypeParser(20, Number);
const db = new pg.Client({ connectionString: direct });
await db.connect();
const q = async (s, a) => (await db.query(s, a)).rows;
// the log can't be emptied (that is the point of it), so its guard is off for this one transaction
await db.query('begin; alter table "PlayEvent" disable trigger user; truncate "Rig","RigShift","TrafficPeriod","TrafficState","PlayEvent","HandledEvent","WorkerLease","QueueEntry","PlaySession","TrialPass","Subscription","Device","MonthlyUsage","LibraryItem","UserStats","UserAchievement","User" cascade; alter table "PlayEvent" enable trigger user; commit');
for (const [id, cap] of Object.entries(CAPACITY)) await db.query(`insert into "Region"(id,name,country,capacity) values($1,$1,'IN',$2) on conflict (id) do update set capacity=$2, online=true`, [id, cap]);
const GAMES = { any: ['stress-a', 'stress-b', 'stress-c'], performance: ['stress-big'] };
for (const g of GAMES.any) await db.query(`insert into "Game"(slug,title,"requiredPlan","syncedAt","updatedAt") values($1,$1,'standard',now(),now()) on conflict do nothing`, [g]);
await db.query(`insert into "Game"(slug,title,"requiredPlan","syncedAt","updatedAt") values('stress-big','stress-big','performance',now(),now()) on conflict do nothing`);
const people = Array.from({ length: PLAYERS }, (_, i) => ({ id: `stress_${i}`, kind: i % 9 < 4 ? 'standard' : i % 9 < 7 ? 'performance' : 'trial', seen: [], lost: 0 }));
for (const p of people) {
  p.token = token(p.id);
  await db.query('insert into "User"(id,email,name,"updatedAt") values($1,$2,$1,now())', [p.id, p.id + '@stress.test']);
  if (p.kind !== 'trial') await db.query(`insert into "Subscription"(id,"userId","razorpaySubscriptionId",plan,months,status,"currentStart","currentEnd","updatedAt") values($1,$1,$2,$3::"PlanId",12,'active',now(),now()+interval '300 days',now())`, [p.id, 'order_' + p.id, p.kind]);
  else for (let n = 0; n < 4; n++) await db.query(`insert into "TrialPass"(id,"userId","orderId","paymentId",amount,"purchasedAt","expiresAt") values($1,$2,$1,'pay',9900,now()-$3*interval '1 minute',now()+interval '30 days')`, [`pass_${p.id}_${n}`, p.id, n]);
}

// ── one player's evening ──
const done = { joined: 0, reloads: 0, played: 0, left: 0, vanished: 0, ignored: 0, crashed: 0, noPicture: 0 };
let stopAt;
async function life(p) {
  // paying players go first, so they leave earlier: the trial line gets its machines after that
  const trial = p.kind === 'trial', over = () => Date.now() > stopAt - (trial ? 0 : SECONDS * 400);
  const joinAs = (game, region, port) => call(p, 'POST', '/queue', { game, region, ...(trial && { trial: true }) }, port);
  await sleep(Math.random() * 1500);
  while (!over()) {
    const region = chance(0.75) ? 'mumbai' : 'dubai', game = p.kind === 'performance' && chance(0.5) ? 'stress-big' : pick(GAMES.any);
    const r = chance(0.3) ? (await Promise.all(PORTS.map((port) => joinAs(game, region, port))))[0] : await joinAs(game, region);
    if (r.json?.code === 'ALREADY_PLAYING') { if (chance(0.5)) await call(p, 'POST', `/sessions/${r.json.session.id}/end`, {}); else await sleep(500); continue; }
    if (r.json?.code === 'NO_TRIAL') return; // all passes played
    if (r.status !== 201) { await sleep(300); continue; }
    done.joined++;
    let e = r.json;
    const mood = Math.random();
    while (e.status === 'waiting' && !over()) {
      p.seen.push([e.id, Date.now()]);
      await sleep(150 + Math.random() * 250);
      if (mood < 0.08 && chance(0.15)) { await Promise.all(PORTS.map((port) => call(p, 'DELETE', `/queue/${e.id}`, undefined, port))); done.left++; e = {}; break; }
      if (mood > 0.92 && chance(0.15)) { done.vanished++; await sleep(1000 * (chance(0.5) ? T.present + 1 : T.drop + 2)); e = {}; break; }
      if (chance(0.15)) {
        done.reloads++;
        const again = await joinAs(game, region);
        if (again.status === 201 && again.json.id !== e.id) { const [old] = await q('select "endReason" r from "QueueEntry" where id=$1', [e.id]); if (!['not_started', 'away'].includes(old.r)) p.lost++; }
        if (again.status === 201) e = again.json;
      } else e = (await call(p, 'GET', `/queue/${e.id}`)).json;
    }
    if (e.status !== 'ready') continue;
    if (mood > 0.4 && mood < 0.47) { done.ignored++; await sleep(1000 * (T.hold + 1)); continue; }
    const s = chance(0.4) ? await Promise.all(PORTS.map((port) => call(p, 'POST', '/sessions', { queueId: e.id, fps: 60 }, port))) : [await call(p, 'POST', '/sessions', { queueId: e.id, launcher: 'Steam' })];
    if (s.length === 2 && s[0].status === 201 && s[1].status === 201 && s[0].json.id !== s[1].json.id) broken.push('two sessions from one turn');
    const id = s.find((x) => x.status === 201)?.json.id;
    if (!id) continue;
    if (mood > 0.5 && mood < 0.57) { done.noPicture++; await call(p, 'POST', `/sessions/${id}/heartbeat`, { playing: false }); await sleep(1000 * (T.connect + 1)); continue; }
    done.played++;
    const beats = 2 + Math.floor(Math.random() * 7);
    for (let i = 0; i < beats; i++) { await call(p, 'POST', `/sessions/${id}/heartbeat`, { playing: true }); await sleep(300); }
    if (mood > 0.6 && mood < 0.72) { done.crashed++; await sleep(1000 * (T.grace + 1)); continue; } // tab closed: it has to end by itself
    await Promise.all((chance(0.4) ? PORTS : [pick(PORTS)]).map((port) => call(p, 'POST', `/sessions/${id}/end`, {}, port)));
  }
}

// ── go ──
await Promise.all(PORTS.map(api));
console.log(`${PLAYERS} players, ${SECONDS} s, 2 API processes, ${Object.values(RIGS).flatMap(Object.values).reduce((a, b) => a + b)} machines${process.env.KAFKA_BROKERS ? ', Kafka' : ''}${process.env.UPSTASH_REDIS_REST_URL ? ', Redis' : ''}${direct !== url ? ', through the pooler' : ''}`);
stopAt = Date.now() + SECONDS * 1000;
const worst = { places: 0, sessions: 0, held: 0 };
let watching = true;
const watcher = (async () => {
  while (watching) {
    const [w] = await q(`select (select max(n) from (select count(*) n from "QueueEntry" where status in ('waiting','ready') group by "userId") x) places, (select max(n) from (select count(*) n from "PlaySession" where status in ('starting','running') group by "userId") x) sessions, (select count(*) from "Rig" where "regionId"='mumbai' and status in ('held','in_use')) held`);
    for (const k in worst) worst[k] = Math.max(worst[k], w[k] ?? 0);
    await sleep(25);
  }
})();
const lives = Promise.all(people.map(life));
await sleep(SECONDS * 400);
alive.get(PORTS[0])?.kill('SIGKILL');
await sleep(4000);
await api(PORTS[0]);
await lives;
// everyone closes their browser: what is still open has to clear up by itself
const quiet = Date.now();
for (;;) {
  const [r] = await q(`select (select count(*) from "QueueEntry" where status in ('waiting','ready')) places, (select count(*) from "PlaySession" where status in ('starting','running')) sessions, (select count(*) from "Rig" where status not in ('free')) rigs, (select count(*) from "PlayEvent" where "publishedAt" is null or "handledAt" is null) events`);
  if (!r.places && !r.sessions && !r.rigs && !r.events) break;
  if (Date.now() - quiet > 90_000 * SLOW) { broken.push('did not clear up: ' + JSON.stringify(r)); break; }
  await sleep(250);
}
const cleared = ((Date.now() - quiet) / 1000).toFixed(1);
watching = false;
await watcher;

// ── check ──
const results = [];
const ok = (what, good, detail = '') => results.push([good, what, detail]);
const log = await q('select seq, id, type, reason, "userId" u, "regionId" region, "queueEntryId" entry, "sessionId" session, "trialPassId" pass, "rigName" rig, at, data from "PlayEvent" order by seq');

// 1. who had which machine, step by step
const holder = new Map(); let twice = 0, turns = 0;
for (const e of log) {
  if (!e.rig) continue;
  const has = holder.get(e.rig);
  if (e.type === 'queue.ready') { turns++; if (has) twice++; holder.set(e.rig, 'q:' + e.entry); }
  else if (e.type === 'queue.started') { if (has !== 'q:' + e.entry) twice++; holder.set(e.rig, 's:' + e.session); }
  else if (e.type === 'queue.expired' || e.type === 'queue.left') { if (has !== 'q:' + e.entry) twice++; holder.delete(e.rig); }
  else if (e.type === 'session.ended' || e.type === 'session.failed') { if (has !== 's:' + e.session) twice++; holder.delete(e.rig); }
}
ok('no machine was ever given to two players', twice === 0, `${turns} turns on ${new Set(log.map((e) => e.rig).filter(Boolean)).size} machines`);
ok('one place and one session per player at every moment', worst.places <= 1 && worst.sessions <= 1);
ok(`never more players than the region allows (Mumbai: ${CAPACITY.mumbai})`, worst.held <= CAPACITY.mumbai, `at most ${worst.held}`);

// 2. priority: at every turn, was somebody passed over who was there and could have used that machine?
const tierOf = { standard: 0, trial: 0, performance: 1 }, rows = new Map((await q('select id, kind, plan::text, priority, "queuedAt" at from "QueueEntry"')).map((r) => [r.id, r]));
const seen = new Map(); for (const p of people) for (const [id, at] of p.seen) (seen.get(id) ?? seen.set(id, []).get(id)).push(at);
const wasThere = (id, at) => (seen.get(id) ?? []).some((s) => s <= at && at - s < (T.present - 1.2) * 1000);
const before = (a, b) => a.priority > b.priority || (a.priority === b.priority && (a.at < b.at || (+a.at === +b.at && a.id < b.id)));
const waiting = new Map(); let passedOver = 0, compared = 0, trialsAtOnce = 0; const trialsOn = new Map();
for (const e of log) {
  if (e.type === 'queue.joined') waiting.set(e.entry, { ...rows.get(e.entry), region: e.region });
  if (e.type === 'queue.ready') {
    const me = rows.get(e.entry), rigTier = /-performance-/.test(e.rig) ? 1 : 0;
    waiting.delete(e.entry);
    for (const w of waiting.values()) {
      if (w.region !== e.region || tierOf[w.plan] > rigTier) continue;
      compared++;
      const first = me.kind === 'trial' && w.kind === 'main' ? true : me.kind === w.kind && before(w, me);
      if (first && wasThere(w.id, +e.at)) passedOver++;
    }
    if (me.kind === 'trial') { trialsOn.set(e.rig, e.region); trialsAtOnce = Math.max(trialsAtOnce, [...trialsOn.values()].filter((r) => r === e.region).length); }
  }
  if (['queue.left', 'queue.expired'].includes(e.type)) { waiting.delete(e.entry); if (e.rig) trialsOn.delete(e.rig); }
  if (['session.ended', 'session.failed'].includes(e.type)) trialsOn.delete(e.rig);
}
ok('the line was kept: paying players first, higher plans first, then by arrival', passedOver === 0, `${compared} comparisons`);
ok(`never more than ${MAX_TRIALS} trials at once in a region`, trialsAtOnce <= MAX_TRIALS, `at most ${trialsAtOnce}`);
ok('no place lost by reloading the page', people.every((p) => !p.lost), `${done.reloads} reloads`);

// 3. trial passes and time
const passes = await q(`select p.id, p.status::text, p."sessionId" s, p."usedSeconds" used, (select count(*) from "PlaySession" x where x."trialPassId"=p.id and x."runningAt" is not null) played, (select extract(epoch from x."playedUntil"-x."runningAt")::float8 from "PlaySession" x where x.id=p."sessionId") secs from "TrialPass" p`);
const wrong = passes.filter((p) => !((p.status === 'unused' && !p.s && !p.played) || (p.status === 'used' && p.s && p.played === 1 && Math.abs(p.used - p.secs) <= 1)));
ok('every trial pass is unused, or used by exactly one played session', wrong.length === 0 && passes.some((p) => p.status === 'used'), `${passes.filter((p) => p.status === 'used').length} used, ${passes.filter((p) => p.status === 'unused').length} unused, ${log.filter((e) => e.type === 'trial.returned').length} given back`);
const [t] = await q(`select count(*) n, count(*) filter (where "playedUntil" is not null) played, coalesce(sum(greatest(1, round(round(extract(epoch from "playedUntil"-"runningAt"))/60))) filter (where round(extract(epoch from "playedUntil"-"runningAt")) > 0),0)::int minutes from "PlaySession"`);
const [lib] = await q('select coalesce(sum("playtimeMinutes"),0)::int m from "LibraryItem"'), [st] = await q('select coalesce(sum("totalMinutes"),0)::int m from "UserStats"');
ok('playtime was booked exactly once per session', lib.m === t.minutes && st.m === t.minutes, `${t.played} played sessions = ${t.minutes} min, library ${lib.m}, profile ${st.m}`);
const drift = await q(`select u."userId", u."usedSeconds" stored, (select coalesce(sum(floor(extract(epoch from s."playedUntil"-s."runningAt"))),0)::int from "PlaySession" s where s."userId"=u."userId" and s."trialPassId" is null) real from "MonthlyUsage" u`);
ok('stored monthly hours match the sessions', drift.every((d) => d.stored === d.real), `${drift.length} players`);
const gone = await q(`select count(*) n, max(extract(epoch from "endedAt"-"playedUntil"))::float8 uncounted from "PlaySession" where "endReason"='disconnected'`);
ok('players who vanished were not charged for the time after', gone[0].n > 0 && gone[0].uncounted > T.grace - 1, `${gone[0].n} sessions`);

// 4. the log
const kinds = {}; for (const e of log) kinds[e.type] = (kinds[e.type] ?? 0) + 1;
const [ends] = await q(`select (select count(*) from "QueueEntry") entries, (select count(*) from "PlaySession") sessions`);
ok('every place and every session has its beginning and its end in the log', kinds['queue.joined'] === ends.entries && kinds['queue.started'] + kinds['queue.left'] + kinds['queue.expired'] === ends.entries && kinds['session.created'] === ends.sessions && kinds['session.ended'] + (kinds['session.failed'] ?? 0) === ends.sessions, `${log.length} events`);
if (process.env.KAFKA_BROKERS) {
  const { KafkaJS } = await import('@confluentinc/kafka-javascript').then((m) => m.default ?? m);
  const user = process.env.KAFKA_SASL_USERNAME;
  const kafka = new KafkaJS.Kafka({ kafkaJS: { clientId: 'stress', brokers: process.env.KAFKA_BROKERS.split(','), ssl: process.env.KAFKA_SSL !== 'false' && !!user, ...(user && { sasl: { mechanism: 'plain', username: user, password: process.env.KAFKA_SASL_PASSWORD } }), logLevel: KafkaJS.logLevel.ERROR } });
  const consumer = kafka.consumer({ kafkaJS: { groupId: GROUPS.check, fromBeginning: true } });
  await consumer.connect(); await consumer.subscribe({ topics: [process.env.KAFKA_PLAY_TOPIC ?? process.env.KAFKA_ACTIVITY_TOPIC ?? 'nimbus.play'] });
  // a message is only the event's id and type, with the player as its key: everything else is looked up in the log
  const mine = new Map(log.map((e) => [e.id, e])), first = new Set(), where = new Map(), lastOf = new Map(); let copies = 0, disorder = 0, split = 0, badKey = 0, extra = 0, at = Date.now();
  await consumer.run({ eachMessage: async ({ partition, message }) => {
    let m; try { m = JSON.parse(message.value.toString()); } catch { return; } // a marker from kafka-test.mjs or one of the API's own
    const e = mine.get(m?.id), key = message.key?.toString();
    if (!e) return;
    at = Date.now();
    if (key !== (e.u ?? 'nimbus')) badKey++;
    if (Object.keys(m).sort().join() !== 'id,type') extra++;
    if (first.has(e.id)) return void copies++;
    first.add(e.id);
    if ((lastOf.get(key) ?? 0) > e.seq) disorder++;
    lastOf.set(key, e.seq);
    if (where.has(key) && where.get(key) !== partition) split++;
    where.set(key, partition);
  } });
  while (first.size < log.length && Date.now() - at < 30_000) await sleep(200);
  await consumer.disconnect();
  ok("Kafka has every event, each player's in order and in one partition", first.size === log.length && !disorder && !split, `${first.size} of ${log.length}, ${copies} sent twice after the crash, ${new Set(where.values()).size} partitions`);
  ok('a message holds only the event id and type, with the player as its key', !badKey && !extra);
  // leave no consumer groups behind on the cluster
  for (const p of [...alive.values()]) p.kill('SIGTERM');
  for (let i = 0; i < 75 && alive.size; i++) await sleep(200);
  const admin = kafka.admin(); await admin.connect();
  await admin.deleteGroups(Object.values(GROUPS)).catch((e) => console.log('consumer groups left behind: ' + e.message));
  await admin.disconnect();
}
// 5. the traffic numbers, from the log alone: go through it event by event and keep count of who is where
const lastRun = Date.now(); while (Date.now() - lastRun < 5000 && (await q('select "ranAt" from "TrafficState"'))[0]?.ranAt < new Date(lastRun)) await sleep(200);
{
  // whoever switches to another game has the new place a few milliseconds before the old one ends: gone only when all their stays are over
  const people = () => { const n = new Map(); return { add: (w) => n.set(w, (n.get(w) ?? 0) + 1), delete: (w) => (n.get(w) > 1 ? n.set(w, n.get(w) - 1) : n.delete(w)), get size() { return n.size; } }; };
  const on = people(), inLine = people(), playing = people(), on_machine = people(); let switches = 0, top = { online: 0, waiting: 0, playing: 0, machines: 0 };
  const rowsQ = await q('select "userId" u, id, "createdAt" a, "readyAt" r, "endedAt" e from "QueueEntry"'), rowsS = await q('select "userId" u, id, "startedAt" a, "runningAt" p, "playedUntil" pu, "endedAt" e from "PlaySession"');
  const steps = []; const stay = (set, who, f, t) => { if (f && t && +f < +t) steps.push([+t, 0, set, who], [+f, 1, set, who]); };
  for (const x of rowsQ) { stay(inLine, x.u, x.a, x.r ?? x.e); stay(on_machine, x.id, x.r, x.e); stay(on, 'q' + x.u, x.a, x.e); }
  for (const x of rowsS) { stay(on_machine, 's' + x.id, x.a, x.e); stay(playing, x.u, x.p, x.pu ?? x.e); stay(on, 's' + x.u, x.a, x.e); }
  for (const x of rowsQ) switches += rowsQ.some((y) => y !== x && y.u === x.u && +y.a < +(x.r ?? x.e) && +y.a > +x.a);
  steps.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  for (const [, inn, set, who] of steps) { set[inn ? 'add' : 'delete'](who); if (inn) top = { online: Math.max(top.online, on.size), waiting: Math.max(top.waiting, inLine.size), playing: Math.max(top.playing, playing.size), machines: Math.max(top.machines, on_machine.size) }; }
  const [d] = await q(`select max("peakOnline") online, max("peakWaiting") waiting, max("peakPlaying") playing, max("peakMachines") machines, sum("joins")::int joins, sum("starts")::int starts from "TrafficPeriod" where unit='hour' and dimension='all'`);
  ok('the traffic history has the same peaks and counts', ['online', 'waiting', 'playing', 'machines'].every((k) => d[k] === top[k]) && d.joins === rowsQ.length && d.starts === rowsS.length, `online ${d.online}, waiting ${d.waiting}, playing ${d.playing}, machines ${d.machines}, ${d.joins} joins; expected ${JSON.stringify(top)}; ${switches} had two places for a moment`);
}
ok('no server errors', broken.length === 0, broken.slice(0, 3).join(' | '));
console.log(`\n${done.joined} joins, ${done.reloads} reloads, ${done.played} sessions played, ${done.left} left, ${done.vanished} vanished in line, ${done.ignored} didn't take their turn, ${done.crashed} closed the tab while playing, ${done.noPicture} never got a picture`);
console.log(`one API process was killed and restarted; everything cleared up by itself ${cleared} s after the last player left\n`);
for (const [good, what, detail] of results) console.log(`${good ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`);
console.log('\nanswers: ' + Object.entries(answers).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(', '));
console.log('logs: ' + TMP);
await db.end();
process.exit(results.every(([g]) => g) ? 0 : 1);
