import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KINDS, POOL, Pool, TIER, amount, machine, place, plan, room } from './pool.mjs';

const G8 = KINDS.standard.gpu, G16 = KINDS.performance.gpu, GI = 1024 ** 3;
const node = (name, { ready = 'True', cordoned = false } = {}) => ({ metadata: { name, labels: { 'kubernetes.io/hostname': name } }, spec: { unschedulable: cordoned }, status: { conditions: [{ type: 'Ready', status: ready }, { type: 'DiskPressure', status: 'False' }], allocatable: { cpu: '220', memory: '1027915200Ki', [G8]: '12', [G16]: '6' } } });
const three = () => room([node('a'), node('b'), node('c')], []);
const want = (o) => ({ standard: { min: 0, spare: 0, max: 99 }, performance: { min: 0, spare: 0, max: 99 }, ...o });

test('reads amounts the way Kubernetes writes them', () => {
  assert.deepEqual(['220', '223263m', '1Ki', '32Gi', undefined, 'x'].map(amount), [220, 223.263, 1024, 32 * GI, 0, 0]);
});

test('three nodes hold exactly 54 players, evenly spread, and the 55th is refused, not squeezed in', () => {
  const { make, short } = plan({ want: want({ standard: { min: 40, max: 99, spare: 0 }, performance: { min: 20, max: 99, spare: 0 } }), pcs: [], nodes: three(), demand: null, now: 0 });
  assert.equal(make.length, 54);
  for (const n of ['a', 'b', 'c']) assert.deepEqual([make.filter((m) => m.node === n && m.tier === 'standard').length, make.filter((m) => m.node === n && m.tier === 'performance').length], [12, 6]);
  assert.deepEqual(short, [{ tier: 'standard', missing: 4 }, { tier: 'performance', missing: 2 }]);
  assert.equal(new Set(make.map((m) => m.name)).size, 54);
});

test('skips a node that is down or being emptied, and counts what other pods use', () => {
  const pods = [{ spec: { nodeName: 'c', containers: [{ resources: { requests: { cpu: '215' } } }] }, status: { phase: 'Running' } }];
  const nodes = room([node('a', { ready: 'Unknown' }), node('b', { cordoned: true }), node('c')], pods);
  assert.equal(place(nodes, { cpu: 9, memory: GI, gpu: G8 }), null);
  assert.equal(place(room([node('a', { ready: 'False' }), node('b')], []), { cpu: 9, memory: GI, gpu: G8 }).name, 'b');
});

test('keeps spares ready while players come, and removes only what stays idle', () => {
  const w = want({ standard: { min: 1, spare: 2, max: 10 } });
  const pcs = [1, 2, 3].map((i) => ({ name: `pc-standard-${i}`, tier: 'standard', free: i === 3, freeSince: 0 }));
  assert.equal(plan({ want: w, pcs, nodes: three(), demand: { standard: { inUse: 2, waiting: 3 } }, now: 1 }).make.length, 4);
  const quiet = { want: w, pcs, nodes: three(), demand: { standard: { inUse: 0, waiting: 0 } } };
  assert.deepEqual(plan({ ...quiet, now: 60e3 }).remove, []);
  assert.deepEqual(plan({ ...quiet, now: 16 * 60e3 }).remove, ['pc-standard-3']);
  assert.deepEqual(plan({ ...quiet, demand: null, now: 16 * 60e3 }).remove, [], 'without word from the backend nothing is removed');
});

test('a PC has nothing it could change except its own disk, and an identity of its own', () => {
  const a = machine({ name: 'pc-standard-1', tier: 'standard', node: 'a' }), b = machine({ name: 'pc-standard-2', tier: 'standard', node: 'a' });
  const spec = a.spec.template.spec;
  assert.deepEqual(spec.volumes.map((v) => (v.persistentVolumeClaim ?? v.ephemeral.persistentVolumeClaim).readOnly ?? false), [true, false, true]);
  assert.ok(!JSON.stringify(a).includes('golden'));
  assert.notEqual(spec.domain.firmware.uuid, b.spec.template.spec.domain.firmware.uuid);
  assert.equal(a.spec.template.metadata.labels['nimbuz.com/temp-disk'], 'true');
});

function cluster() {
  const c = { list: [], claims: [], deleted: [], failClaim: false,
    nodes: async () => [node('a'), node('b'), node('c')], allPods: async () => [], vms: async () => c.list,
    createVm: async (v) => { if (c.list.some((x) => x.metadata.name === v.metadata.name)) throw Object.assign(new Error('exists'), { status: 409 }); const vm = { ...v, metadata: { ...v.metadata, uid: `u-${v.metadata.name}` } }; c.list.push(vm); return vm; },
    createClaim: async (p) => { if (c.failClaim) throw new Error('storage is away'); if (c.claims.some((x) => x.metadata.name === p.metadata.name)) throw Object.assign(new Error('exists'), { status: 409 }); c.claims.push(p); },
    deleteVm: async (n) => { c.deleted.push(n); c.list = c.list.filter((v) => v.metadata.name !== n); } };
  return c;
}

test('a node that is gone for 5 minutes is replaced on the others, a short hiccup is not', async () => {
  let now = 0, down = false;
  const c = cluster();
  c.nodes = async () => [node('a', { ready: down ? 'Unknown' : 'True' }), node('b'), node('c')];
  const pool = new Pool({ kube: c, want: want({ standard: { min: 3, spare: 0, max: 5 } }), nodes: ['a', 'b', 'c'], log() {}, now: () => now });
  await pool.turn(); down = true;
  await pool.turn(); now = 60e3; await pool.turn();
  assert.equal(c.list.length, 3);
  now = 301e3; await pool.turn(); await pool.turn();
  assert.equal(c.list.length, 4);
  assert.notEqual(c.list[3].spec.template.spec.nodeSelector['kubernetes.io/hostname'], 'a');
});

test('makes the PCs and their disks once, on different nodes, and finishes what was interrupted', async () => {
  const c = cluster(), events = [], w = want({ standard: { min: 2, spare: 0, max: 5 } });
  const make = () => new Pool({ kube: c, want: w, nodes: ['a', 'b', 'c'], onEvent: (e) => events.push(e), log() {} });
  c.failClaim = true;
  await assert.rejects(make().turn(), /storage is away/);
  c.failClaim = false;
  const next = make(); // another manager takes over
  await next.turn(); await next.turn();
  assert.deepEqual(c.list.map((v) => [v.metadata.name, v.metadata.labels[POOL], v.metadata.labels[TIER], v.spec.template.spec.nodeSelector['kubernetes.io/hostname']]), [['pc-standard-1', 'v1', 'standard', 'a'], ['pc-standard-2', 'v1', 'standard', 'b']]);
  assert.deepEqual(c.claims.map((p) => [p.metadata.name, p.spec.storageClassName, p.metadata.ownerReferences[0].uid]), [['pc-standard-1-windows-temp', 'nvmesh-temp-a', 'u-pc-standard-1'], ['pc-standard-2-windows-temp', 'nvmesh-temp-b', 'u-pc-standard-2']]);
  assert.deepEqual(events.map((e) => e.pc), ['pc-standard-2']);
});
