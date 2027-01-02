import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { guestCommand } from './guest.mjs';
import { Kube } from './kube.mjs';
import { claim, whileLeading } from './leader.mjs';
import { cardOf, NOTE, Pc } from './pc.mjs';
import { ApiError, metrics } from './server.mjs';

const files = { 'nimbuz-library.ps1': Buffer.from('x'), 'NimbuzSeat.cs': Buffer.from('y'), 'SteamOwned.cs': Buffer.from('z') };
const until = async (ok, ms = 4000) => { for (const end = Date.now() + ms; Date.now() < end; ) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error('waited too long'); };

/** A cluster with PCs in it. What runs on them is told apart by the words in the script. */
function cluster({ disposable = true } = {}) {
  let n = 0, lease = null, version = 0;
  const c = {
    namespace: 'gaming', pods: {}, ran: [], deleted: [], dead: false,
    add(vm) { c.pods[vm] = { name: `launcher-${++n}`, uid: `u${n}`, notes: {} }; },
    vm: async () => ({ spec: { runStrategy: disposable ? 'Always' : 'Manual', template: { metadata: { labels: disposable ? { 'nimbuz.com/temp-disk': 'true' } : {} } } } }),
    vmi: async (vm) => c.pods[vm] && { metadata: { uid: c.pods[vm].uid }, status: { phase: 'Running' } },
    podOf: async (vm) => c.pods[vm] && { ...c.pods[vm], notes: { ...c.pods[vm].notes } },
    annotatePod: async (name, a) => { for (const p of Object.values(c.pods)) if (p.name === name) Object.assign(p.notes, a); },
    deleteVmi: async (vm) => { c.deleted.push(vm); c.dead = false; c.add(vm); },
    warm: true, calls: [],
    async exec(_pod, _container, cmd, input) {
      if (cmd.at(-1).includes('MDEV_PCI_RESOURCE')) return '/sys/devices/pci0000:37/0000:37:01.0/0000:38:01.3/4b2f0c9e-5b1a-4a57-9c0e-3f5b7c1d2e3f\n';
      const req = JSON.parse(/'(\{"execute".*\})'/.exec(input)[1]);
      const script = Buffer.from(req.arguments['input-data'], 'base64').toString();
      const action = /-Action (\w+)/.exec(script)?.[1] ?? (script.includes('NimbuzSeat -ErrorAction') ? 'signed in?' : 'other');
      c.ran.push(action);
      c.calls.push(script);
      if (c.dead) throw new Error('Guest agent is not responding');
      return { 'signed in?': 'in', other: 'none', Ready: '{"ready":true,"epic":42,"ubisoft":15,"ea":3,"problems":[]}', Clean: '{"id":"s","clean":true,"left":[]}', Open: '{"id":"s","attempt":1}', Close: '{"id":"s","attempt":1,"cleaned":true}', State: '{"id":"s","attempt":1,"program":"a.exe"}', Reload: '{"id":"s","attempt":1,"reloads":1}', Warm: JSON.stringify({ warm: c.warm, why: c.warm ? 'opened' : 'epic did not get to the sign-in' }) }[action];
    },
    lease: async () => lease && structuredClone(lease),
    createLease: async (_n, spec) => { if (lease) throw Object.assign(new Error('exists'), { status: 409 }); lease = { metadata: { name: 'l', v: ++version }, spec }; },
    replaceLease: async (l) => { if (l.metadata.v !== version) throw Object.assign(new Error('conflict'), { status: 409 }); lease = { ...structuredClone(l), metadata: { ...l.metadata, v: ++version } }; },
  };
  return c;
}
const make = (kube, api, over = {}) => new Pc({ name: 'pc-1', kube, files, log() {}, api: async (path, body) => (path === 'rigs/setup' ? {} : api(body)), ...over });

test('prepares a PC once, opens the game, and reports what it sees', async () => {
  const c = cluster(); c.add('pc-1');
  const got = [], answers = [{ order: { do: 'open', path: 'A', launcher: 'epic', attempt: 1 } }, { watch: 's' }, { watch: 's' }];
  const pc = make(c, (b) => (got.push(b), answers.shift()));
  await pc.turn(); await pc.turn(); await pc.turn();
  assert.equal(c.ran.filter((a) => a === 'Ready').length, 1);
  assert.deepEqual(got.map((b) => b.launch?.program ?? b.launch?.attempt ?? null), [null, 1, 'a.exe']);
  assert.equal(pc.state, 'playing');
});

test('after a session the PC is started as new before it is reported clean', async () => {
  const c = cluster(); c.add('pc-1');
  const got = [], answers = [{ order: { do: 'clean', id: 's' } }, {}];
  const pc = make(c, (b) => (got.push(b), answers.shift()));
  await pc.turn(AbortSignal.timeout(20_000)); await pc.turn();
  assert.deepEqual(c.deleted, ['pc-1']);
  assert.ok(c.ran.lastIndexOf('Ready') < c.ran.indexOf('Clean'));
  assert.equal(got[1].clean.clean, true);
  assert.equal(pc.resets, 1);
});

// seen on 2 January 2027: new games came in, the PC was to start as new for them, and a player was faster. It started twice afterwards
test('a start for new games and the one after a session are one start', async () => {
  for (const [wish, left] of [['fresh', null], ['fresh-scan', 'scan'], ['scan', 'scan']]) {
    const c = cluster(); c.add('pc-1');
    const answers = [{ order: { do: 'clean', id: 's' } }], pc = make(c, () => answers.shift() ?? {});
    pc.wants = wish;
    await pc.turn(AbortSignal.timeout(20_000));
    assert.equal(pc.wants, left);
    assert.deepEqual(c.deleted, ['pc-1']);
  }
});

test('never touches a PC that keeps its disk, like golden', async () => {
  const c = cluster({ disposable: false }); c.add('pc-1');
  const pc = make(c, () => ({ order: { do: 'clean', id: 's' } }));
  await assert.rejects(pc.turn(), /left alone/);
  await assert.rejects(pc.startAsNew(), /left alone/);
  assert.deepEqual([c.ran, c.deleted], [[], []]);
});

test('a silent PC is repaired only when nobody is on it', async () => {
  let now = 0;
  for (const playing of [true, false]) {
    const c = cluster(); c.add('pc-1');
    const pc = make(c, () => (playing ? { watch: 's' } : {}), { now: () => now });
    await pc.turn();
    c.dead = true;
    await pc.repair(); now += 200e3; await pc.repair(AbortSignal.timeout(20_000));
    assert.deepEqual(c.deleted, playing ? [] : ['pc-1']);
  }
});

test('when the leader stops during a game, the next one carries on without preparing or resetting anything', async () => {
  const c = cluster(); c.add('pc-1');
  const lead = (me, stop) => whileLeading(c, 'l', me, async (signal) => { const pc = make(c, () => ({ watch: 's' })); leaders.push(me); await pc.run(signal); }, stop, () => {});
  const leaders = [], a = new AbortController(), b = new AbortController();
  const one = lead('a', a.signal); await until(() => leaders.length === 1);
  const two = lead('b', b.signal);
  await until(() => c.ran.includes('State'));
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(leaders, ['a']);
  a.abort(); await one;
  await until(() => leaders.length === 2, 9000);
  const before = c.ran.length; await until(() => c.ran.length > before + 1, 6000);
  assert.deepEqual([leaders, c.deleted, c.ran.filter((x) => x === 'Ready').length], [['a', 'b'], [], 1]);
  assert.ok(c.pods['pc-1'].notes[NOTE]);
  b.abort(); await two;
});

test('a lease is taken only when it has run out, and only by one', async () => {
  const c = cluster(), t = Date.now();
  assert.equal(await claim(c, 'l', 'a', t), true);
  assert.equal(await claim(c, 'l', 'b', t + 10_000), false);
  assert.deepEqual((await Promise.all([claim(c, 'l', 'b', t + 16_000), claim(c, 'l', 'c', t + 16_000)])).filter(Boolean), [true]);
});

test('the command for the PC is valid, bounded, and takes no foreign names', () => {
  const cmd = guestCommand('gaming_pc-1', "it's 'quoted'; $(rm -rf /)");
  execFileSync('bash', ['-n'], { input: cmd });
  assert.ok(!cmd.includes('rm -rf'));
  assert.throws(() => guestCommand('x; rm', 'y'), /machine name/);
  assert.throws(() => guestCommand('gaming_pc-1', 'x'.repeat(120_000)), /too large/);
});

test('exec: sends stdin on its channel and reads the result', async () => {
  const sent = [];
  class Socket {
    constructor(url, o) { this.url = url; assert.equal(o.headers.Authorization, 'Bearer t'); setTimeout(() => this.onopen()); }
    send(d) { sent.push(Buffer.from(d)); if (d[0] !== 255) return; const m = (ch, s) => this.onmessage({ data: Buffer.concat([Buffer.from([ch]), Buffer.from(s)]) }); m(1, 'hel'); m(1, 'lo'); m(3, this.url.includes('bad') ? '{"status":"Failure","message":"exit 1"}' : '{"status":"Success"}'); }
    close() {}
  }
  const k = new Kube({ url: 'https://k', namespace: 'gaming', token: () => 't', Socket });
  assert.equal(await k.exec('p', 'compute', ['bash', '-s'], 'x'.repeat(40_000)), 'hello');
  assert.deepEqual(sent.map((b) => [b[0], b.length]), [[0, 32_769], [0, 7_233], [255, 2]]);
  await assert.rejects(k.exec('bad', 'compute', ['x'], ''), /exit 1/);
});

test('metrics name every PC while leading, and a backend outage is told apart', () => {
  const text = metrics([{ name: 'pc-1', state: 'free', answeredAt: Date.now(), lastResetSeconds: 107, resets: 2, repairs: 0 }], true);
  assert.match(text, /nimbuz_pc_state\{pc="pc-1",state="free"\} 1/);
  assert.match(text, /nimbuz_pc_reset_seconds\{pc="pc-1"\} 107/);
  assert.equal(metrics([], false), '# TYPE nimbuz_manager_leading gauge\nnimbuz_manager_leading 0\n');
  assert.equal(new ApiError('x').name, 'ApiError');
});

test('no player gets a PC before its stores are at their sign-in, and it is asked again soon', async () => {
  let now = 0;
  const c = cluster(); c.add('pc-1'); c.warm = false;
  const pc = make(c, () => ({}), { now: () => now });
  const turn = async () => { await pc.turn(); pc.answeredAt = now; };
  await turn();
  assert.deepEqual([pc.state, pc.storesReady, pc.takesPlayers(), pc.cold], ['free', false, false, 'epic did not get to the sign-in']);
  now += 5e3; await turn();
  assert.equal(c.ran.filter((a) => a === 'Warm').length, 1);
  now += 11e3; c.warm = true; await turn();
  assert.deepEqual([pc.takesPlayers(), pc.cold, pc.coldFor()], [true, '', 0]);
  // the stores themselves are down: then it is used all the same
  c.warm = false; now += 61e3; await turn();
  assert.equal(pc.takesPlayers(), false);
  pc.anyway = () => true;
  assert.equal(pc.takesPlayers(), true);
});

test('after a session the stores are opened before the backend hears that the PC is clean', async () => {
  const c = cluster(); c.add('pc-1');
  const pc = make(c, (b) => (b.clean ? (c.ran.push('told'), {}) : c.ran.includes('Clean') ? {} : { order: { do: 'clean', id: 's' } }));
  await pc.turn(AbortSignal.timeout(20_000)); await pc.turn();
  assert.deepEqual(c.ran.slice(c.ran.indexOf('Clean')), ['Clean', 'Warm', 'told']);
  assert.equal(pc.storesReady, true);
});

test('loads the sign-in again when told to, looks with patience, and never takes an unknown order for "close"', async () => {
  const c = cluster(); c.add('pc-1');
  const got = [], answers = [{ order: { do: 'reload', id: 's', attempt: 1, n: 1 }, watch: 's' }, { watch: 's' }, { order: { do: 'dance', id: 's' } }];
  const pc = make(c, (b) => (got.push(b), answers.shift()));
  await pc.turn();
  assert.equal(c.ran.at(-1), 'Reload');
  assert.equal(await pc.turn(), 0);
  assert.equal(got[1].launch.reloads, 1);
  assert.match(c.calls.at(-1), /-Action State .*-Wait 8/);
  const before = c.ran.length;
  await assert.rejects(pc.turn(), /doesn't know: dance/);
  assert.equal(c.ran.length, before);
});

test('finds the graphics card a PC is on', async () => {
  assert.equal(cardOf('/sys/devices/pci0000:37/0000:37:01.0/0000:38:00.4/4b2f0c9e-5b1a-4a57-9c0e-3f5b7c1d2e3f\n'), '0000:38');
  assert.equal(cardOf(''), null);
  assert.equal(cardOf('/sys/bus/mdev/devices/x'), null);
  const c = cluster(); c.add('pc-1'); c.pods['pc-1'].node = 'n1';
  const pc = make(c, () => ({}));
  await pc.turn();
  assert.deepEqual([pc.node, pc.card], ['n1', '0000:38']);
});

test('every helper file fits into one call to the PC', () => {
  for (const name of ['nimbuz-library.ps1', 'NimbuzSeat.cs', 'SteamOwned.cs']) {
    const body = gzipSync(readFileSync(new URL(`../deploy/agent/${name}`, import.meta.url))).toString('base64');
    assert.ok(guestCommand('gaming_pc-1', body + 'x'.repeat(700)).length < 128_000, name);
  }
});

test('should our look at the stores fail on every PC, they are used all the same', async () => {
  let now = 0;
  const c = cluster(); c.add('pc-1');
  const exec = c.exec;
  c.exec = async (...a) => { const r = await exec(...a); if (c.ran.at(-1) === 'Warm') throw new Error('a mistake in the helper'); return r; };
  const pc = make(c, () => ({}), { now: () => now });
  await assert.rejects(pc.turn(), /a mistake/);
  now += 5e3; await pc.turn(); pc.answeredAt = now;
  assert.deepEqual([pc.state, pc.takesPlayers(), pc.coldFor() > 0, pc.cold], ['free', false, true, 'a mistake in the helper']);
  pc.anyway = () => true; // what the crew says when it is like this on many
  assert.equal(pc.takesPlayers(), true);
});

test('an order does not wait for the end of a long look: the PC is woken, once', async () => {
  const c = cluster(); c.add('pc-1');
  const exec = c.exec;
  let wake, asked = 0;
  c.exec = async (...a) => {
    const r = await exec(...a);
    if (c.calls.at(-1)?.includes('wake.txt')) { c.woken = (c.woken ?? 0) + 1; wake(); return 'ok'; }
    if (c.ran.at(-1) === 'State') await new Promise((ok) => (wake = ok));
    return r;
  };
  // while the PC looks, the player presses "Try again". The backend hands that out a single time
  const again = { order: { do: 'open', id: 's', path: 'A', launcher: 'epic', attempt: 2 }, watch: 's' };
  const pc = make(c, (b) => (++asked === 3 && !b.launch ? again : { watch: 's' }));
  const from = Date.now();
  assert.equal(await pc.turn(), 0);
  assert.ok(Date.now() - from < 3500);
  assert.equal(c.woken, 1);
  await pc.turn();
  assert.deepEqual([c.ran.at(-1), asked], ['Open', 3]); // carried out, without asking once more
  const sent = JSON.parse(Buffer.from(/-Order '([^']+)'/.exec(c.calls.at(-1))[1], 'base64').toString());
  assert.equal(sent.attempt, 2);
});
