import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Crew, Orders, gate } from './crew.mjs';
import { Pc } from './pc.mjs';
import { metrics } from './server.mjs';

const MIN = 60e3;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** A PC that does nothing by itself. */
const still = (name, o = {}) => ({ name, state: 'free', wants: null, startedAt: 1, trouble: '', ip: '10.244.1.1', withdrawn: false, takesPlayers() { return this.state === 'free' && !this.withdrawn; }, run: async () => {}, ...o });
function crew({ pcs, busy = [], changed = null, vm = async () => null, now = () => 0 }) {
  const said = [];
  const c = new Crew({ kube: { vm, podOf: async () => null }, log() {}, now, installers: ['golden'], names: () => pcs.map((p) => ({ name: p.name, tier: 'standard' })), make: (n) => pcs.find((p) => p.name === n), api: async (path, body) => (said.push([path, body]), { busy, libraryChangedAt: changed && new Date(changed).toISOString() }) });
  return { c, said };
}
const signal = new AbortController().signal;

test('many questions at once become one, and each PC gets its own answer', async () => {
  const asked = [];
  const o = new Orders(async (path, body) => (asked.push([path, body.vms]), { answers: { b: { order: { do: 'open' }, watch: 's' } } }), 10);
  assert.deepEqual(await Promise.all([o.ask('a'), o.ask('b'), o.ask('a')]), [{ order: null, watch: null }, { order: { do: 'open' }, watch: 's' }, { order: null, watch: null }]);
  assert.deepEqual(asked, [['rigs/launch-many', ['a', 'b']]]);
  const broken = new Orders(async () => { throw new Error('down'); }, 1);
  assert.deepEqual((await Promise.allSettled([broken.ask('a'), broken.ask('b')])).map((r) => r.reason.message), ['down', 'down']);
});

test('only so many PCs prepare themselves at a time, and a failure frees its place', async () => {
  let inside = 0, most = 0;
  const slot = gate(3);
  const all = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => slot(async () => { most = Math.max(most, ++inside); await pause(2); inside--; if (i % 2) throw new Error('x'); })));
  assert.deepEqual([most, inside, all.filter((r) => r.status === 'rejected').length], [3, 0, 5]);
});

test('names every PC, and follows the pool', async () => {
  const pcs = [still('a'), still('b', { state: 'preparing' })];
  const { c, said } = crew({ pcs });
  await c.turn(signal);
  assert.deepEqual(said[0], ['rigs/pool', { pcs: [{ name: 'a', tier: 'standard', ready: true, ip: '10.244.1.1' }, { name: 'b', tier: 'standard', ready: false, ip: '10.244.1.1' }] }]);
  pcs.pop();
  await c.turn(signal);
  assert.deepEqual(c.list().map((p) => p.name), ['a']);
});

test('a PC is taken out only when no player has it', async () => {
  for (const busy of [['a'], []]) {
    const a = still('a'), { c, said } = crew({ pcs: [a], busy });
    await c.turn(signal);
    assert.equal(await c.withdraw(a), !busy.length);
    assert.equal(said.at(-1)[1].pcs[0].ready, false);
    assert.equal(a.withdrawn, !busy.length);
  }
});

test('after a change of the library old PCs start again, a few at a time, and only new ones look for games', async () => {
  let t = 100 * MIN;
  const pcs = Array.from({ length: 12 }, (_, i) => still(`p${i}`, { startedAt: (i < 10 ? 10 : 90) * MIN }));
  const { c } = crew({ pcs, changed: 50 * MIN, now: () => t });
  await c.turn(signal);
  const wants = (w) => pcs.filter((p) => p.wants === w).map((p) => p.name);
  assert.equal(wants('fresh').length, 3); // a quarter of 12
  await c.turn(signal);
  assert.equal(wants('fresh').length, 3);
  t += 4 * MIN;
  await c.turn(signal);
  assert.equal(wants('scan').length, 1);
  assert.ok(['p10', 'p11'].includes(wants('scan')[0]));
});

test('a PC that runs for long starts again before it looks for games', async () => {
  let t = 0;
  const pcs = [still('a', { startedAt: 1 })], { c } = crew({ pcs, now: () => t });
  t = 5 * 60 * MIN;
  await c.turn(signal);
  assert.equal(pcs[0].wants, 'fresh-scan');
});

test('the PC that installs games is only read, and only while it may write to the library', async () => {
  const looked = [];
  const vm = (claim, readOnly) => async (n) => (looked.push(n), { spec: { template: { spec: { volumes: [{ persistentVolumeClaim: { claimName: claim, readOnly } }] } } } });
  for (const [claim, readOnly] of [['game-library-shared', true], ['game-library-build', true]]) {
    const { c, said } = crew({ pcs: [still('a')], vm: vm(claim, readOnly) });
    c.kube.podOf = async () => assert.fail('it must not be touched');
    await c.turn(signal);
    assert.deepEqual(said.map((s) => s[0]), ['rigs/pool']);
  }
  assert.deepEqual(looked, ['golden', 'golden']);
});

test('an empty PC that is wanted fresh is started as new, unless a player was faster', async () => {
  for (const free of [false, true]) {
    const deleted = [];
    let n = 1;
    const kube = {
      namespace: 'g', vm: async () => ({ spec: { runStrategy: 'Always', template: { metadata: { labels: { 'nimbuz.com/temp-disk': 'true' } } } } }), vmi: async () => ({ metadata: { uid: `u${n}` }, status: { phase: 'Running' } }),
      podOf: async () => ({ name: `l${n}`, uid: `u${n}`, notes: {}, ip: `10.0.0.${n}`, startedAt: n }), annotatePod: async () => {}, deleteVmi: async (v) => { deleted.push(v); n++; },
      exec: async (_p, _c, _x, input) => { const s = Buffer.from(JSON.parse(/'(\{"execute".*\})'/.exec(input)[1]).arguments['input-data'], 'base64').toString(); const out = s.includes('NimbuzSeat -ErrorAction') ? 'in' : s.includes('-Action Ready') ? '{"ready":false,"address":true,"epic":1,"ubisoft":1,"ea":1,"problems":["Epic: x isn\'t there"]}' : s.includes('-Action Warm') ? '{"warm":true,"why":""}' : 'none'; return out; },
    };
    kube.exec = ((inner) => async (...a) => inner(...a))(kube.exec);
    const said = [];
    const pc = new Pc({ name: 'pc-1', kube, files: { 'nimbuz-library.ps1': Buffer.from('x') }, log() {}, scanAfter: Infinity, spread: 1e9, api: async (path, body) => (said.push([path, body]), {}) });
    pc.withdraw = async () => free;
    await pc.turn(AbortSignal.timeout(20_000)).catch((e) => assert.fail(e.message));
    assert.deepEqual([pc.state, pc.ip, said[0]], ['free', '10.0.0.1', ['rigs/setup', { vm: 'pc-1', ip: '10.0.0.1' }]]);
    pc.wants = 'fresh-scan';
    await pc.turn(AbortSignal.timeout(20_000));
    assert.deepEqual([deleted.length, pc.wants, pc.ip, pc.withdrawn], free ? [1, 'scan', '10.0.0.2', false] : [0, null, '10.0.0.1', false]);
  }
});

test('a PC without a secret for its passes is never used', async () => {
  const kube = { vm: async () => ({ spec: { runStrategy: 'Always', template: { metadata: { labels: { 'nimbuz.com/temp-disk': 'true' } } } } }), podOf: async () => ({ name: 'l', uid: 'u', notes: {}, ip: '10.0.0.1', startedAt: 1 }), namespace: 'g', exec: async (_p, _c, _x, input) => (Buffer.from(JSON.parse(/'(\{"execute".*\})'/.exec(input)[1]).arguments['input-data'], 'base64').toString().includes('-Action Ready') ? '{"ready":false,"address":true,"problems":["no secret for the passes: anyone could connect"]}' : 'none') };
  const pc = new Pc({ name: 'pc-1', kube, files: { 'nimbuz-library.ps1': Buffer.from('x') }, log() {}, api: async () => ({}) });
  await assert.rejects(pc.turn(), /no secret/);
  assert.equal(pc.takesPlayers(), false);
});

test('metrics say whether the backend answers and how many PCs are ready', () => {
  const text = metrics([still('a', { storesReady: true }), still('b', { state: 'resetting' })], true, null, { trouble: '', lastScan: null, storesDown: () => false });
  assert.match(text, /nimbuz_backend_ok 1\n# TYPE nimbuz_stores_ok gauge\nnimbuz_stores_ok 1\n# TYPE nimbuz_pcs_ready gauge\nnimbuz_pcs_ready 1\n/);
  assert.match(text, /nimbuz_pc_stores_ready\{pc="a"\} 1/);
});

const cold = (minutes, o = {}) => ({ cold: 'epic did not get to the sign-in', coldFor: () => minutes * MIN, ...o });

test('a PC whose store does not open is started as new, three at a time and not again and again', async () => {
  let t = 0;
  const pcs = Array.from({ length: 20 }, (_, i) => still(`p${i}`, i < 4 ? cold(5) : cold(0))), { c } = crew({ pcs, now: () => t });
  const fresh = () => pcs.filter((p) => p.wants === 'fresh').map((p) => p.name);
  await c.turn(signal);
  assert.deepEqual(fresh(), ['p0', 'p1', 'p2']);
  for (const p of pcs) p.wants = null; // they did it, and it didn't help
  await c.turn(signal);
  assert.deepEqual(fresh(), ['p3']);
  pcs[3].wants = null;
  await c.turn(signal);
  assert.deepEqual(fresh(), []);
  t += 13 * MIN;
  await c.turn(signal);
  assert.equal(fresh().length, 3);
  // one that has just been opened, or that somebody plays on, is left alone
  const { c: d } = crew({ pcs: [still('a', cold(3)), still('b', cold(9, { state: 'playing' }))] });
  await d.turn(signal);
  assert.deepEqual(d.list().map((p) => p.wants), [null, null]);
});

test("when many PCs can't open a store it is the store: they stay in use and none is started as new", async () => {
  const said = [], pcs = Array.from({ length: 20 }, (_, i) => still(`p${i}`, cold(i < 9 ? 30 : 0))), { c } = crew({ pcs });
  c.log = (m) => said.push(m);
  await c.turn(signal);
  assert.equal(c.storesDown(), true);
  assert.deepEqual(pcs.filter((p) => p.wants).length, 0);
  assert.deepEqual([pcs[0].anyway(), said.length, /9 of 20 PCs/.test(said[0])], [true, 1, true]);
  for (const p of pcs) p.coldFor = () => 0;
  assert.equal(c.storesDown(), false);
});

test('tells the backend where a PC is and why it is not ready', async () => {
  const { c, said } = crew({ pcs: [still('a', { node: 'n1', card: '0000:38' }), still('b', { cold: 'steam did not get to the sign-in', takesPlayers: () => false })] });
  await c.turn(signal);
  assert.deepEqual(said[0][1].pcs, [{ name: 'a', tier: 'standard', ready: true, ip: '10.244.1.1', node: 'n1', card: '0000:38' }, { name: 'b', tier: 'standard', ready: false, ip: '10.244.1.1', note: 'steam did not get to the sign-in' }]);
});
