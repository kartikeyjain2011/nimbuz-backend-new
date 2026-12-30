import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { guestCommand } from './guest.mjs';
import { Kube } from './kube.mjs';
import { claim, whileLeading } from './leader.mjs';
import { NOTE, Pc } from './pc.mjs';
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
    async exec(_pod, _container, _cmd, input) {
      const req = JSON.parse(/'(\{"execute".*\})'/.exec(input)[1]);
      const script = Buffer.from(req.arguments['input-data'], 'base64').toString();
      const action = /-Action (\w+)/.exec(script)?.[1] ?? (script.includes('NimbuzSeat -ErrorAction') ? 'signed in?' : 'other');
      c.ran.push(action);
      if (c.dead) throw new Error('Guest agent is not responding');
      return { 'signed in?': 'in', other: 'none', Ready: '{"ready":true,"epic":42,"ubisoft":15,"ea":3,"problems":[]}', Clean: '{"id":"s","clean":true,"left":[]}', Open: '{"id":"s","attempt":1}', State: '{"id":"s","attempt":1,"program":"a.exe"}', Warm: '{}' }[action];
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
