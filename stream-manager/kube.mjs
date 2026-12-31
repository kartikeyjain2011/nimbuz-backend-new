// The few things the manager needs from Kubernetes, without a library: read, patch, delete, a lease, and a command in a pod.
import { readFileSync } from 'node:fs';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
/** Exec channels of Kubernetes (v5.channel.k8s.io): the first byte of every message says which one it is. */
const STDIN = 0, STDOUT = 1, STDERR = 2, STATUS = 3, CLOSE = 255;

export class KubeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Kube {
  constructor({ url = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`, namespace, token = () => readFileSync(`${SA}/token`, 'utf8').trim(), Socket = WebSocket } = {}) {
    Object.assign(this, { url, namespace, token, Socket });
  }

  async request(path, { method = 'GET', body, type = 'application/json', timeout = 20_000 } = {}) {
    // the token is read every time: Kubernetes renews it while we run
    const res = await fetch(this.url + path, { method, headers: { Authorization: `Bearer ${this.token()}`, ...(body && { 'Content-Type': type }) }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const text = await res.text();
    if (!res.ok) {
      let why = text;
      try { why = JSON.parse(text).message ?? text; } catch {}
      throw new KubeError(res.status, String(why).slice(0, 300));
    }
    return text ? JSON.parse(text) : null;
  }

  #vms = (kind, name) => `/apis/kubevirt.io/v1/namespaces/${this.namespace}/${kind}/${encodeURIComponent(name)}`;
  vm = (name) => this.request(this.#vms('virtualmachines', name));
  vmi = (name) => this.request(this.#vms('virtualmachineinstances', name)).catch(missing);
  deleteVmi = (name) => this.request(this.#vms('virtualmachineinstances', name), { method: 'DELETE' }).catch(missing);

  vms = async (labels) => (await this.request(`/apis/kubevirt.io/v1/namespaces/${this.namespace}/virtualmachines?labelSelector=${encodeURIComponent(labels)}`)).items;
  createVm = (body) => this.request(`/apis/kubevirt.io/v1/namespaces/${this.namespace}/virtualmachines`, { method: 'POST', body });
  deleteVm = (name) => this.request(this.#vms('virtualmachines', name), { method: 'DELETE' }).catch(missing);
  createClaim = (body) => this.request(`/api/v1/namespaces/${this.namespace}/persistentvolumeclaims`, { method: 'POST', body });
  nodes = async () => (await this.request('/api/v1/nodes')).items;
  allPods = async () => (await this.request('/api/v1/pods')).items;

  /** The pod a PC runs in now. A new start is a new pod. */
  async podOf(vm) {
    const list = await this.request(`/api/v1/namespaces/${this.namespace}/pods?labelSelector=${encodeURIComponent(`vm.kubevirt.io/name=${vm}`)}`);
    const up = list.items.filter((p) => p.status.phase === 'Running' && !p.metadata.deletionTimestamp);
    return up.length === 1 ? { name: up[0].metadata.name, uid: up[0].metadata.uid, node: up[0].spec.nodeName, notes: up[0].metadata.annotations ?? {}, ip: up[0].status.podIP ?? null, startedAt: Date.parse(up[0].status.startTime ?? up[0].metadata.creationTimestamp) || 0 } : null;
  }

  annotatePod = (name, annotations) => this.request(`/api/v1/namespaces/${this.namespace}/pods/${name}`, { method: 'PATCH', type: 'application/merge-patch+json', body: { metadata: { annotations } } });

  #lease = (name = '') => `/apis/coordination.k8s.io/v1/namespaces/${this.namespace}/leases${name && `/${name}`}`;
  lease = (name) => this.request(this.#lease(name), { timeout: 4000 }).catch(missing);
  createLease = (name, spec) => this.request(this.#lease(), { method: 'POST', timeout: 4000, body: { apiVersion: 'coordination.k8s.io/v1', kind: 'Lease', metadata: { name }, spec } });
  /** Refused with 409 when someone else wrote it since it was read. */
  replaceLease = (lease) => this.request(this.#lease(lease.metadata.name), { method: 'PUT', timeout: 4000, body: lease });

  /** Runs a command in a pod with `input` on its stdin. Resolves with stdout, rejects with why it failed. */
  exec(pod, container, command, input, { timeout = 180_000 } = {}) {
    const q = new URLSearchParams([['container', container], ['stdin', 'true'], ['stdout', 'true'], ['stderr', 'true'], ...command.map((c) => ['command', c])]);
    return new Promise((ok, fail) => {
      const ws = new this.Socket(`${this.url.replace(/^http/, 'ws')}/api/v1/namespaces/${this.namespace}/pods/${pod}/exec?${q}`, { protocols: ['v5.channel.k8s.io'], headers: { Authorization: `Bearer ${this.token()}` } });
      ws.binaryType = 'arraybuffer';
      const out = [], err = [];
      let status = null, over = false;
      const end = (error) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        const said = Buffer.concat(err).toString().trim().split('\n').pop();
        if (error) return fail(new Error(said || error));
        ok(Buffer.concat(out).toString());
      };
      const timer = setTimeout(() => end('the command took too long'), timeout);
      ws.onopen = () => {
        const data = Buffer.from(input);
        for (let at = 0; at < data.length; at += 32_768) ws.send(Buffer.concat([Buffer.from([STDIN]), data.subarray(at, at + 32_768)]));
        ws.send(Buffer.from([CLOSE, STDIN]));
      };
      ws.onmessage = ({ data }) => {
        const b = Buffer.from(data);
        if (b[0] === STDOUT) out.push(b.subarray(1));
        else if (b[0] === STDERR) err.push(b.subarray(1));
        else if (b[0] === STATUS) {
          try { status = JSON.parse(b.subarray(1).toString()); } catch { status = { status: 'Failure', message: 'unreadable answer' }; }
          end(status.status === 'Success' ? null : status.message || 'the command failed');
        }
      };
      ws.onerror = () => end('no connection to the machine');
      ws.onclose = () => end(status ? null : 'the connection to the machine broke off');
    });
  }
}

const missing = (e) => {
  if (e.status === 404) return null;
  throw e;
};
