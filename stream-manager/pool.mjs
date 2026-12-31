// The pool: one stock of player PCs over all GPU nodes. Decides how many there should be and where, and makes or removes them.
// Nothing is copied for a PC: it reads the shared Windows and the shared games, and writes to a small disk that is emptied at
// every start (deploy/temp-disk).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const POOL = 'nimbuz.com/pool';
export const TIER = 'nimbuz.com/tier';
const HOST = 'kubernetes.io/hostname';
const GI = 1024 ** 3;

/** A node away for this long is taken for lost. Shorter is a hiccup, and its PCs are still running. */
const LOST_MS = 5 * 60e3;

/**
 * What a PC of each kind gets. `cpu` and `memory` below also count what KubeVirt needs next to the PC itself.
 * A server has 4 cards of 48 GB, and a card holds one size: 6 Standard (8 GB) or 3 Performance (16 GB). Mixed on one card
 * NVIDIA allows even fewer. So 16 + 4 doesn't fit one server, but 18 + 3, 18 + 3 and 12 + 6 give the same 48 + 12 over three,
 * and each of them uses the same 192 processors and 768 GB.
 */
export const KINDS = {
  standard: { cores: 8, memoryGi: 32, gpu: 'nvidia.com/NVIDIA_L40S-8Q' },
  performance: { cores: 16, memoryGi: 64, gpu: 'nvidia.com/NVIDIA_L40S-16Q' },
};
const need = (k) => ({ cpu: k.cores + 1, memory: (k.memoryGi + 3) * GI, gpu: k.gpu });

/** Kubernetes' ways to write an amount: 220, 223263m, 1027915200Ki, 32Gi. */
export function amount(q) {
  const m = /^(\d+(?:\.\d+)?)(m|k|M|G|T|Ki|Mi|Gi|Ti)?$/.exec(String(q ?? 0));
  if (!m) return 0;
  return Number(m[1]) * ({ m: 1e-3, k: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: GI, Ti: 1024 ** 4 }[m[2]] ?? 1);
}

/** What is left on each node, from what its pods have asked for. A node that isn't healthy, or is being emptied, has nothing. */
export function room(nodes, pods) {
  const asked = (pod) => {
    const sum = {}, most = {};
    for (const c of pod.spec.containers) for (const [k, v] of Object.entries(c.resources?.requests ?? {})) sum[k] = (sum[k] ?? 0) + amount(v);
    for (const c of pod.spec.initContainers ?? []) for (const [k, v] of Object.entries(c.resources?.requests ?? {})) most[k] = Math.max(most[k] ?? 0, amount(v));
    for (const k of Object.keys(most)) sum[k] = Math.max(sum[k] ?? 0, most[k]);
    return sum;
  };
  return nodes.map((n) => {
    const total = Object.fromEntries(Object.entries(n.status.allocatable).map(([k, v]) => [k, amount(v)]));
    const free = { ...total };
    for (const p of pods) if (p.spec.nodeName === n.metadata.name && !['Succeeded', 'Failed'].includes(p.status.phase)) for (const [k, v] of Object.entries(asked(p))) if (k in free) free[k] -= v;
    const ok = !n.spec.unschedulable && n.status.conditions.some((c) => c.type === 'Ready' && c.status === 'True') && !n.status.conditions.some((c) => c.type !== 'Ready' && c.status === 'True');
    return { name: n.metadata.labels?.[HOST] ?? n.metadata.name, ok, total, free };
  });
}

const fits = (node, w, perNode) => node.ok && (node.count ?? 0) < perNode && node.free.cpu >= w.cpu && node.free.memory >= w.memory && (node.free[w.gpu] ?? 0) >= 1;
const take = (node, w) => { node.free.cpu -= w.cpu; node.free.memory -= w.memory; node.free[w.gpu] -= 1; node.count = (node.count ?? 0) + 1; };

/** The node for one more PC: the emptiest that has room, so a node that fails takes as few players with it as possible. */
export function place(nodes, w, perNode = Infinity) {
  const share = (n) => Math.min(n.free[w.gpu] / n.total[w.gpu], n.free.cpu / n.total.cpu, n.free.memory / n.total.memory);
  return nodes.filter((n) => fits(n, w, perNode)).sort((a, b) => share(b) - share(a) || a.name.localeCompare(b.name))[0] ?? null;
}

/**
 * What to do now. `want`: { standard: { min, spare, max } }. `demand`: { standard: { inUse, waiting } }, or null = nobody told us,
 * then only the minimum is kept and nothing is removed. `pcs`: [{ name, tier, free, freeSince }].
 */
export function plan({ want, pcs, nodes, demand, now, perNode = Infinity, idleMs = 15 * 60e3 }) {
  const left = nodes.map((n) => ({ ...n, free: { ...n.free }, count: pcs.filter((p) => p.node === n.name).length }));
  const taken = new Set(pcs.map((p) => p.name));
  const make = [], remove = [], short = [];
  for (const [tier, w] of Object.entries(want)) {
    const kind = need(KINDS[tier]);
    // one on a node that is gone doesn't count: another takes its place on a healthy node
    const mine = pcs.filter((p) => p.tier === tier && !p.lost);
    const d = demand?.[tier];
    const target = Math.min(w.max, Math.max(w.min, d ? d.inUse + d.waiting + w.spare : w.min));
    for (let n = mine.length; n < target; n++) {
      const node = place(left, kind, perNode);
      if (!node) { short.push({ tier, missing: target - n }); break; }
      take(node, kind);
      let i = 1;
      while (taken.has(`pc-${tier}-${i}`)) i++;
      taken.add(`pc-${tier}-${i}`);
      make.push({ name: `pc-${tier}-${i}`, tier, node: node.name });
    }
    // only on word from the backend, one at a time, and only one nobody has needed for a while
    if (d && mine.length > target) {
      const idle = mine.filter((p) => p.free && now - p.freeSince >= idleMs).sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
      if (idle.length) remove.push(idle[0].name);
    }
  }
  return { make, remove, short };
}

/** The PC itself. The same machine as the tested ones, with an identity of its own. */
export function machine({ name, tier, node, windows = 'windows-shared-v1', library = 'game-library-shared' }) {
  const k = KINDS[tier];
  const labels = { 'app.kubernetes.io/part-of': 'nimbuz', [POOL]: 'v1', [TIER]: tier, 'nimbuz.com/temp-disk': 'true' };
  const hook = [{ args: ['--version', 'v1alpha3'], image: 'quay.io/kubevirt/sidecar-shim:v1.8.4', configMap: { name: 'nimbuz-temp-disk-hook', key: 'on_define_domain.py', hookPath: '/usr/bin/onDefineDomain' } }];
  const disk = (n, more) => ({ name: n, disk: { bus: 'virtio' }, cache: 'writeback', io: 'threads', ...more });
  const same = { blockSize: { matchVolume: { enabled: true } } };
  return {
    apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', metadata: { name, labels },
    spec: { runStrategy: 'Always', template: {
      metadata: { labels, annotations: { 'hooks.kubevirt.io/hookSidecars': JSON.stringify(hook), 'kubevirt.io/pci-topology-version': 'v3' } },
      spec: {
        architecture: 'amd64', terminationGracePeriodSeconds: 180,
        nodeSelector: { [HOST]: node, 'nimbusplay.com/node-role': 'gaming' },
        tolerations: [{ key: 'nvidia.com/gpu', operator: 'Exists', effect: 'NoSchedule' }],
        dnsPolicy: 'None', dnsConfig: { nameservers: ['1.1.1.1', '8.8.8.8'], options: [{ name: 'ndots', value: '1' }] },
        networks: [{ name: 'default', pod: {} }],
        domain: {
          clock: { utc: {}, timer: { hpet: { present: false }, hyperv: {}, pit: { tickPolicy: 'delay' }, rtc: { tickPolicy: 'catchup' } } },
          cpu: { cores: k.cores, sockets: 1, threads: 1, maxSockets: 1, model: 'host-passthrough', dedicatedCpuPlacement: true },
          machine: { type: 'q35' }, memory: { guest: `${k.memoryGi}Gi` },
          resources: { requests: { memory: `${k.memoryGi}Gi` }, limits: { memory: `${k.memoryGi}Gi` } },
          firmware: { bootloader: { efi: { secureBoot: true } }, uuid: randomUUID(), serial: randomUUID() },
          features: { acpi: {}, apic: {}, smm: { enabled: true }, hyperv: { frequencies: {}, ipi: {}, reenlightenment: {}, relaxed: {}, reset: {}, runtime: {}, spinlocks: { spinlocks: 8191 }, synic: {}, synictimer: { direct: { enabled: true } }, tlbflush: { enabled: true }, vapic: {}, vpindex: {} } },
          devices: {
            autoattachMemBalloon: false, blockMultiQueue: true, networkInterfaceMultiqueue: true, tpm: {},
            inputs: [{ bus: 'usb', name: 'tablet', type: 'tablet' }],
            interfaces: [{ name: 'default', model: 'virtio', masquerade: {} }],
            gpus: [{ name: 'gpu0', deviceName: k.gpu, virtualGPUOptions: { display: { enabled: false } } }],
            disks: [disk('windows', { bootOrder: 1, ...same }), disk('windows-temp', same), disk('library', { serial: 'NIMBUSGAME', blockSize: { custom: { logical: 4096, physical: 4096 } } })],
          },
        },
        volumes: [
          { name: 'windows', persistentVolumeClaim: { claimName: windows, readOnly: true } },
          { name: 'windows-temp', persistentVolumeClaim: { claimName: `${name}-windows-temp` } },
          { name: 'library', ephemeral: { persistentVolumeClaim: { claimName: library, readOnly: true } } },
        ],
      },
    } },
  };
}

/** Its own small disk, on the node it runs on. Belongs to the PC: Kubernetes removes it together with the PC. */
export const tempDisk = ({ name, node, uid }) => ({
  apiVersion: 'v1', kind: 'PersistentVolumeClaim',
  metadata: { name: `${name}-windows-temp`, labels: { 'app.kubernetes.io/part-of': 'nimbuz', [POOL]: 'v1' }, ownerReferences: [{ apiVersion: 'kubevirt.io/v1', kind: 'VirtualMachine', name, uid, blockOwnerDeletion: false }] },
  spec: { accessModes: ['ReadWriteOnce'], volumeMode: 'Block', storageClassName: `nvmesh-temp-${node.replaceAll('.', '-')}`, resources: { requests: { storage: '25Gi' } } },
});

export class Pool {
  pcs = [];
  nodes = [];
  short = [];
  made = 0;
  removed = 0;
  trouble = '';
  /** `demand()`: how many are playing and waiting per kind, or null when nobody can say. `onEvent`: told of everything that is done. */
  constructor({ kube, want, nodes, perNode = Infinity, demand = async () => null, onEvent = () => {}, log, now = Date.now }) {
    Object.assign(this, { kube, want, perNode, only: new Set(nodes), demand, onEvent, log, now });
  }

  async look() {
    const [nodes, pods, vms] = await Promise.all([this.kube.nodes(), this.kube.allPods(), this.kube.vms(`${POOL}=v1`)]);
    this.nodes = room(nodes.filter((n) => this.only.has(n.metadata.labels?.[HOST])), pods);
    // a PC that was just made has no pod yet; its place is taken all the same
    const up = new Set(pods.map((p) => p.metadata.labels?.['vm.kubevirt.io/name']).filter(Boolean));
    for (const vm of vms) if (!up.has(vm.metadata.name)) { const n = this.nodes.find((x) => x.name === vm.spec.template.spec.nodeSelector?.[HOST]); if (n) take(n, need(KINDS[vm.metadata.labels[TIER]])); }
    for (const n of this.nodes) if (n.ok) this.#away.delete(n.name); else if (!this.#away.has(n.name)) this.#away.set(n.name, this.now());
    const lost = (n) => this.now() - (this.#away.get(n) ?? Infinity) >= LOST_MS;
    this.pcs = vms.filter((v) => !v.metadata.deletionTimestamp).map((v) => ({ lost: lost(v.spec.template.spec.nodeSelector[HOST]), name: v.metadata.name, tier: v.metadata.labels[TIER], node: v.spec.template.spec.nodeSelector[HOST], up: v.status?.printableStatus === 'Running', uid: v.metadata.uid }));
  }

  async turn() {
    await this.look();
    const demand = await this.demand();
    const free = demand?.free ?? {};
    const { make, remove, short } = plan({ want: this.want, perNode: this.perNode, nodes: this.nodes, demand, now: this.now(), pcs: this.pcs.map((p) => ({ ...p, free: p.name in free, freeSince: free[p.name] ?? Infinity })) });
    if (short.length && JSON.stringify(short) !== JSON.stringify(this.short)) this.log(`no room for ${short.map((s) => `${s.missing} ${s.tier}`).join(' and ')}: every node is full`);
    this.short = short;
    for (const pc of this.pcs) await this.#disk(pc); // finishes what a manager that died had begun
    for (const pc of make) {
      const vm = await this.kube.createVm(machine(pc)).catch((e) => { if (e.status !== 409) throw e; });
      if (!vm) continue;
      await this.#disk({ ...pc, uid: vm.metadata.uid });
      this.made++;
      this.log(`made ${pc.name} on ${pc.node}`);
      await this.onEvent({ type: 'pc.created', pc: pc.name, tier: pc.tier, node: pc.node });
    }
    for (const name of remove) {
      await this.kube.deleteVm(name);
      this.removed++;
      this.log(`removed ${name}: nobody needed it`);
      await this.onEvent({ type: 'pc.removed', pc: name });
    }
  }

  #away = new Map();
  #disks = new Set();
  async #disk({ name, node, uid }) {
    if (this.#disks.has(uid)) return;
    await this.kube.createClaim(tempDisk({ name, node, uid })).catch((e) => { if (e.status !== 409) throw e; });
    this.#disks.add(uid);
  }

  async run(signal, every = 10_000) {
    while (!signal.aborted) {
      try {
        await this.turn();
        this.trouble = '';
      } catch (e) {
        if (e.message !== this.trouble) this.log('pool:', (this.trouble = e.message));
      }
      await sleep(every, null, { signal }).catch(() => {});
    }
  }
}
