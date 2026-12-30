import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlanId } from '@prisma/client';
import { KubeService, type VirtualMachine } from './kube.service';

export const LABEL = {
  pool: 'nimbus.io/pool',
  region: 'nimbus.io/region',
  tier: 'nimbus.io/tier',
} as const;

export const ANN = {
  lease: 'nimbus.io/lease',
  user: 'nimbus.io/lease-user',
  at: 'nimbus.io/leased-at',
  /** read by the guest on the next stream start; writing them does not restart a running stream */
  session: 'nimbus.io/session-id',
  vm: 'nimbus.io/vm-id',
} as const;

/** { "mumbai": { "basic": 4, "pro": 2, "premium": 1, "ultimate": 1 } } */
type PoolConfig = Record<string, Partial<Record<PlanId, number>>>;

export type PoolVm = {
  name: string;
  region: string;
  tier: PlanId;
  publicIp?: string;
  /** KubeVirt's own word for it: Stopped, Starting, Running, … */
  state: string;
  stopped: boolean;
  /** session it is marked for */
  lease?: string;
  leaseStale: boolean;
  protected: boolean;
};

/** Set on each VM once: the public IP its agent is reachable on (KubeVirt only reports the pod IP). */
export const PUBLIC_IP_ANNOTATION = 'nimbus.io/public-ip';

const STALE_LEASE_MS = 12 * 60 * 60_000;
/** The cluster says no because it is already so. */
const ignoring = (status: number) => (e: { status?: number }) => {
  if (e.status !== status) throw e;
  return null;
};

@Injectable()
export class VmPoolService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(VmPoolService.name);
  private timer?: NodeJS.Timeout;
  private reconciling = false;

  constructor(
    private readonly kube: KubeService,
    private readonly config: ConfigService,
  ) {}

  /** True when the backend is connected to the cluster. */
  get enabled() {
    return this.kube.enabled;
  }

  private get pool(): PoolConfig {
    try {
      return JSON.parse(this.config.get('VM_POOL') ?? '{}');
    } catch {
      return {};
    }
  }

  onModuleInit() {
    if (!this.kube.enabled) return;
    void this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** The machines labelled for the pool, as the cluster sees them right now. */
  async list(): Promise<PoolVm[]> {
    const vms = await this.kube.listVMs(`${LABEL.pool}=gaming`);
    return vms.flatMap((vm) => {
      const { name, labels, annotations } = vm.metadata;
      const region = labels?.[LABEL.region];
      const t = labels?.[LABEL.tier];
      if (!region || !t || !(t in PlanId)) return [];
      const state = vm.status?.printableStatus ?? 'Stopped';
      const at = Date.parse(annotations?.[ANN.at] ?? '');
      return [{ name, region, tier: t as PlanId, publicIp: annotations?.[PUBLIC_IP_ANNOTATION], state, stopped: state === 'Stopped', lease: annotations?.[ANN.lease], leaseStale: Date.now() - at > STALE_LEASE_MS, protected: this.protectedVms.has(name) }];
    });
  }

  /**
   * One step towards a running machine for this session. Our database has already given it to the session, so a mark
   * left by someone else is out of date. Can be repeated, and carried on by another API process.
   */
  async startStep(name: string, sessionId: string, userId: string): Promise<{ ip: string; node?: string } | null> {
    if (this.protectedVms.has(name)) throw new Error(`${name} is protected (POOL_PROTECTED_VMS)`);
    const vm = await this.kube.getVM(name);
    if (vm.metadata.annotations?.[ANN.lease] !== sessionId) {
      // the template's annotations go to the machine that starts and to its pod: metrics get the session's id from there,
      // and the stream program can (SESSION_ID and NIMBUS_VM_ID, see deploy/ROLLOUT.md)
      const names = { [ANN.session]: sessionId, [ANN.vm]: name };
      const marked = await this.kube
        .patchVM(name, { metadata: { resourceVersion: vm.metadata.resourceVersion, annotations: { [ANN.lease]: sessionId, [ANN.user]: userId, [ANN.at]: new Date().toISOString() } }, spec: { template: { metadata: { annotations: names } } } })
        .catch(ignoring(409));
      if (!marked) return null; // changed in the meantime: look again next time
    }
    const vmi = await this.kube.getVMI(name);
    if (vmi?.status?.phase === 'Failed') throw new Error('the machine crashed while starting');
    const ip = vmi?.status?.interfaces?.find((i) => i.ipAddress)?.ipAddress;
    if (vmi?.status?.phase === 'Running' && ip) return { ip: ip.split('/')[0], node: vmi.status.nodeName };
    if (!vmi && (vm.status?.printableStatus ?? 'Stopped') === 'Stopped') await this.kube.start(name).catch(ignoring(409)); // 409: it is starting already
    return null;
  }

  /** The machine isn't running (any more), whether or not it is still in the pool. */
  async isDown(name: string) {
    const phase = (await this.kube.getVMI(name))?.status?.phase;
    return !phase || phase === 'Failed' || phase === 'Succeeded';
  }

  /** One step towards a machine that is off and unmarked. True when it is. */
  async stopStep(name: string): Promise<boolean> {
    if (this.protectedVms.has(name)) return true;
    const vm = await this.kube.getVM(name).catch(ignoring(404));
    if (!vm) return true;
    const state = vm.status?.printableStatus ?? 'Stopped';
    if (state !== 'Stopped') {
      if (state !== 'Stopping') await this.kube.stop(name).catch(ignoring(409)); // 409: it is stopping already
      return false;
    }
    if (vm.metadata.annotations?.[ANN.lease]) await this.kube.patchVM(name, { metadata: { resourceVersion: vm.metadata.resourceVersion, annotations: { [ANN.lease]: null, [ANN.user]: null, [ANN.at]: null } } });
    return true;
  }

  /** Free/total VMs per region and tier, for capacity display and queue ETAs. */
  async capacity() {
    if (!this.kube.enabled) return null;
    const vms = await this.kube.listVMs(`${LABEL.pool}=gaming`);
    const out: Record<string, Record<string, { total: number; free: number; running: number }>> = {};
    for (const vm of vms) {
      const r = vm.metadata.labels?.[LABEL.region] ?? 'unknown';
      const t = vm.metadata.labels?.[LABEL.tier] ?? 'unknown';
      const cell = ((out[r] ??= {})[t] ??= { total: 0, free: 0, running: 0 });
      cell.total++;
      if (!vm.metadata.annotations?.[ANN.lease] && vm.status?.printableStatus === 'Stopped') cell.free++;
      if (vm.status?.printableStatus === 'Running') cell.running++;
    }
    return out;
  }

  /** Keep the pool at the configured size (VM_CREATE_MODE=clone only). */
  async reconcile() {
    if (this.reconciling || !this.kube.enabled) return;
    this.reconciling = true;
    try {
      // Default "adopt" mode: the pool is your existing VMs (NVMesh disks with games installed) — never create any.
      if (this.config.get('VM_CREATE_MODE') !== 'clone') return;
      if (!this.config.get('GOLDEN_IMAGE_PVC') && !this.config.get('SOURCE_DISK_PVC')) {
        this.log.warn('VM_CREATE_MODE=clone but no GOLDEN_IMAGE_PVC / SOURCE_DISK_PVC set — not creating VMs');
        return;
      }

      const vms = await this.kube.listVMs(`${LABEL.pool}=gaming`);
      for (const [region, tiers] of Object.entries(this.pool)) {
        for (const [t, want] of Object.entries(tiers) as [PlanId, number][]) {
          const mine = vms.filter((vm) => vm.metadata.labels?.[LABEL.region] === region && vm.metadata.labels?.[LABEL.tier] === t);
          const names = new Set(mine.map((vm) => vm.metadata.name));
          // numbered, so two API processes that do this at once ask for the same names and the cluster refuses the second
          for (let n = 1, missing = want - mine.length; missing > 0; n++) {
            const name = `nimbus-${region}-${t}-${n}`;
            if (names.has(name)) continue;
            missing--;
            this.log.log(`Creating pool VM ${name}`);
            await this.kube.createVM(this.template(name, region, t)).catch((e: Error & { status?: number }) => e.status !== 409 && this.log.error(`create failed: ${e.message}`));
          }
        }
      }
    } catch (e) {
      this.log.error(`reconcile failed: ${(e as Error).message}`);
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * Add an existing VM (created in kubevirt-manager, NVMesh disks with games installed) to the pool
   * by labelling it. Its disks are left untouched.
   */
  async adopt(name: string, region: string, tier: PlanId, publicIp?: string) {
    if (this.protectedVms.has(name)) throw new ServiceUnavailableException(`${name} is protected (POOL_PROTECTED_VMS) and can't join the pool`);
    await this.kube.patchVM(name, {
      metadata: {
        labels: { [LABEL.pool]: 'gaming', [LABEL.region]: region, [LABEL.tier]: tier },
        ...(publicIp && { annotations: { [PUBLIC_IP_ANNOTATION]: publicIp } }),
      },
    });
    return this.kube.getVM(name);
  }

  /** Remove a VM from the pool (labels only; the VM and its NVMesh volumes stay). */
  async unadopt(name: string) {
    await this.kube.patchVM(name, { metadata: { labels: { [LABEL.pool]: null, [LABEL.region]: null, [LABEL.tier]: null } } });
  }

  /** VMs the pool must never touch (the golden/build VM that owns the RWO game library). */
  get protectedVms() {
    return new Set((this.config.get<string>('POOL_PROTECTED_VMS') ?? 'golden-windows-build').split(',').map((s) => s.trim()).filter(Boolean));
  }

  /**
   * Only used with VM_CREATE_MODE=clone. Boot disk = CDI clone of GOLDEN_IMAGE_PVC on NVMesh.
   * Game library (np-game-library is Block + RWO, so it can't be shared as-is):
   *   GAME_LIBRARY_MODE=clone  → each VM gets its own NVMesh clone of GAME_LIBRARY_PVC (from GAME_LIBRARY_NAMESPACE)
   *   GAME_LIBRARY_MODE=shared → GAME_LIBRARY_PVC is an RWX/ROX copy in the VM namespace, attached read-only to every VM
   *   GAME_LIBRARY_MODE=none   → games live on the boot disk
   * The games disk keeps serial NIMBUSGAME so Windows maps it to the same drive letter as on the golden VM.
   */
  private template(name: string, region: string, tier: PlanId): VirtualMachine {
    const ns = this.kube.namespace;
    const bootClass = this.config.get('K8S_STORAGE_CLASS') ?? 'nvmesh-raid10';
    const source = this.config.get<string>('GOLDEN_IMAGE_PVC') || this.config.getOrThrow<string>('SOURCE_DISK_PVC');
    const bootSize = this.config.get('BOOT_DISK_SIZE') ?? '500Gi';

    const libMode = (this.config.get<string>('GAME_LIBRARY_MODE') ?? 'none') as 'clone' | 'shared' | 'none';
    const library = this.config.get<string>('GAME_LIBRARY_PVC');
    const libNs = this.config.get<string>('GAME_LIBRARY_NAMESPACE') ?? ns;
    const libClass = this.config.get<string>('GAME_LIBRARY_STORAGE_CLASS') ?? 'nvmesh-golden-retain';
    const libSize = this.config.get<string>('GAME_LIBRARY_SIZE') ?? '7451Gi';
    const libSerial = this.config.get<string>('GAME_LIBRARY_SERIAL') ?? 'NIMBUSGAME';
    const withLib = libMode !== 'none' && !!library;

    let nodeSelector: Record<string, string> | undefined;
    try {
      const raw = this.config.get<string>('VM_NODE_SELECTOR');
      nodeSelector = raw ? (JSON.parse(raw.replace('{region}', region)) as Record<string, string>) : undefined;
    } catch {
      nodeSelector = undefined;
    }

    const dataVolumeTemplates: unknown[] = [
      {
        metadata: { name: `${name}-boot` },
        spec: {
          source: { pvc: { namespace: ns, name: source } },
          storage: { storageClassName: bootClass, accessModes: ['ReadWriteOnce'], resources: { requests: { storage: bootSize } } },
        },
      },
    ];
    if (withLib && libMode === 'clone') {
      dataVolumeTemplates.push({
        metadata: { name: `${name}-games` },
        spec: {
          source: { pvc: { namespace: libNs, name: library } },
          storage: { storageClassName: libClass, accessModes: ['ReadWriteOnce'], volumeMode: 'Block', resources: { requests: { storage: libSize } } },
        },
      });
    }

    const gamesVolume =
      libMode === 'clone' ? { name: 'games', dataVolume: { name: `${name}-games` } } : { name: 'games', persistentVolumeClaim: { claimName: library!, readOnly: true } };

    return {
      metadata: { name, labels: { [LABEL.pool]: 'gaming', [LABEL.region]: region, [LABEL.tier]: tier } },
      spec: {
        runStrategy: 'Halted',
        instancetype: { kind: 'VirtualMachineClusterInstancetype', name: `nimbus-${tier}` },
        dataVolumeTemplates,
        template: {
          metadata: { labels: { [LABEL.pool]: 'gaming', [LABEL.region]: region, [LABEL.tier]: tier } },
          spec: {
            ...(nodeSelector && { nodeSelector }),
            domain: {
              devices: {
                disks: [
                  { name: 'boot', bootOrder: 1, disk: { bus: 'virtio' } },
                  ...(withLib ? [{ name: 'games', serial: libSerial, disk: { bus: 'virtio', ...(libMode === 'shared' && { readonly: true }) } }] : []),
                ],
                interfaces: [{ name: 'default', masquerade: {} }],
              },
            },
            networks: [{ name: 'default', pod: {} }],
            volumes: [{ name: 'boot', dataVolume: { name: `${name}-boot` } }, ...(withLib ? [gamesVolume] : [])],
          },
        },
      },
    };
  }
}
