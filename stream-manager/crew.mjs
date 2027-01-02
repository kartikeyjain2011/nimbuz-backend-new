// All PCs of the pool towards the backend: names them, asks for their orders in one question, and keeps the game list true.
import { setTimeout as sleep } from 'node:timers/promises';
import { onPc } from './guest.mjs';

const MIN = 60e3;
/** The disk that games are installed on, with the right to write. Only the PC that installs games ever has it. */
const WRITES = 'game-library-build';

/** A PC whose stores don't get to their sign-in for this long is started as new, and not again before the second time is over. */
const COLD_MS = 4 * MIN;
const COLD_AGAIN_MS = 12 * MIN;
/** So many at a time are started as new for it. */
const HEAL = 3;

/** Gathers the questions of many PCs for a moment and asks them as one. */
export class Orders {
  #waiting = new Map();
  constructor(api, window = 250) {
    Object.assign(this, { api, window });
  }
  ask(vm) {
    return new Promise((ok, fail) => {
      if (!this.#waiting.size) setTimeout(() => void this.#send(), this.window);
      const list = this.#waiting.get(vm) ?? [];
      this.#waiting.set(vm, [...list, { ok, fail }]);
    });
  }
  async #send() {
    const asked = this.#waiting;
    this.#waiting = new Map();
    try {
      const { answers } = await this.api('rigs/launch-many', { vms: [...asked.keys()] });
      for (const [vm, list] of asked) for (const { ok } of list) ok(answers[vm] ?? { order: null, watch: null });
    } catch (e) {
      for (const list of asked.values()) for (const { fail } of list) fail(e);
    }
  }
}

/** Lets only so many in at once. */
export function gate(most) {
  let inside = 0;
  const line = [];
  return async (job) => {
    if (inside >= most) await new Promise((ok) => line.push(ok));
    else inside++;
    try {
      return await job();
    } finally {
      const next = line.shift();
      if (next) next();
      else inside--;
    }
  };
}

export class Crew {
  pcs = new Map();
  trouble = '';
  libraryChangedAt = 0;
  lastScan = null;
  #nextScan;
  #nextInstallerScan = 0;
  #reporting = null;

  /** `make(name)`: a Pc. `names()`: [{ name, tier, up }]. `installers`: PCs that may be used to install games. */
  constructor({ kube, api, make, names, installers = [], log, now = Date.now, scanEvery = 30 * MIN }) {
    Object.assign(this, { kube, api, make, names, installers, log, now, scanEvery });
    this.#nextScan = now() + 3 * MIN;
  }

  list = () => [...this.pcs.values()].map((x) => x.pc);

  /** PCs that came or went since the last look. */
  #muster(signal) {
    const there = this.names();
    for (const { name, tier } of there) {
      if (this.pcs.has(name)) continue;
      const stop = new AbortController();
      const pc = this.make(name);
      pc.withdraw = () => this.withdraw(pc);
      pc.anyway = () => this.storesDown();
      this.pcs.set(name, { pc, tier, stop, done: pc.run(AbortSignal.any([signal, stop.signal])) });
    }
    for (const [name, x] of this.pcs) {
      if (there.some((p) => p.name === name)) continue;
      x.stop.abort();
      this.pcs.delete(name);
    }
  }

  /** Tells the backend which PCs there are and which of them can take a player. */
  report() {
    // never two at once, or an older one could arrive last
    const mine = (this.#reporting ?? Promise.resolve()).catch(() => {}).then(async () => {
      const pcs = [...this.pcs.values()].map(({ pc, tier }) => ({ name: pc.name, tier, ready: pc.takesPlayers(), ...(pc.ip && { ip: pc.ip }), ...(pc.node && { node: pc.node }), ...(pc.card && { card: pc.card }), ...((pc.trouble || pc.cold) && { note: (pc.trouble || pc.cold).slice(0, 300) }) }));
      const r = await this.api('rigs/pool', { pcs });
      this.libraryChangedAt = r.libraryChangedAt ? Date.parse(r.libraryChangedAt) : 0;
      return r;
    });
    this.#reporting = mine;
    return mine;
  }

  /** Takes an empty PC out before it is started as new. False = a player was faster. */
  async withdraw(pc) {
    pc.withdrawn = true;
    try {
      const { busy } = await this.report();
      if (!busy.includes(pc.name)) return true;
    } catch {
      /* not sure: then it stays */
    }
    pc.withdrawn = false;
    return false;
  }

  /**
   * Is it the stores, or our look at them, and not the PCs? When more than a third of them don't get to a sign-in, Epic or Steam is
   * down or has changed. Then the PCs stay in use (most games may still work), and none is started as new for it.
   */
  storesDown() {
    const all = this.list(), cold = all.filter((p) => p.coldFor?.() >= MIN).length, down = cold > Math.max(4, all.length / 3);
    if (down !== this.#down) this.log((this.#down = down) ? `the stores don't open on ${cold} of ${all.length} PCs: it isn't the PCs, they stay in use` : 'the stores open again');
    return down;
  }
  #down = false;

  /** One that can't open its stores gets no player (Pc.takesPlayers); if that lasts, it is started as new. */
  #heal() {
    if (this.storesDown()) return;
    const now = this.now(), room = HEAL - this.list().filter((p) => p.wants === 'fresh' || p.state === 'resetting').length;
    for (const p of this.list().filter((x) => x.state === 'free' && !x.wants && x.coldFor?.() >= COLD_MS && now - (this.#healed.get(x.name) ?? -Infinity) >= COLD_AGAIN_MS).slice(0, Math.max(0, room))) {
      p.wants = 'fresh';
      this.#healed.set(p.name, now);
      this.log(`${p.name} starts as new: ${p.cold}`);
    }
  }
  #healed = new Map();

  /** New games: which PC looks for them, and which have to start again to see them. */
  async #library() {
    const now = this.now();
    const installing = await this.#installer(now);
    const idle = this.list().filter((p) => p.state === 'free' && !p.wants && p.startedAt);
    // started before the last change: they don't see it. A few at a time, and never more than a quarter of the empty ones
    const old = idle.filter((p) => p.startedAt < this.libraryChangedAt).sort((a, b) => a.startedAt - b.startedAt);
    const room = Math.min(4, Math.ceil(idle.length / 4)) - this.list().filter((p) => p.wants === 'fresh' || p.state === 'resetting').length;
    for (const p of old.slice(0, Math.max(0, room))) p.wants = 'fresh';
    // the PC on which games are being installed knows better than any other
    if (installing || now < this.#nextScan) return;
    const [newest] = idle.filter((p) => p.startedAt >= this.libraryChangedAt && !p.wants).sort((a, b) => b.startedAt - a.startedAt);
    if (!newest) return;
    this.#nextScan = now + 10 * MIN; // if this one doesn't manage it
    newest.wants = now - newest.startedAt > this.scanEvery ? 'fresh-scan' : 'scan';
  }

  scanned(pc, r) {
    this.lastScan = { at: new Date(this.now()).toISOString(), pc, received: r.received, created: r.created, missing: r.missing, status: r.status };
    this.#nextScan = this.now() + this.scanEvery;
  }

  /** Epic and Ubisoft write down their games on the PC that installed them, not on the disk with the games. It is only read. */
  async #installer(now) {
    if (now < this.#nextInstallerScan) return this.installing;
    this.#nextInstallerScan = now + MIN;
    this.installing = false;
    for (const name of this.installers) {
      const vm = await this.kube.vm(name).catch((e) => { if (e.status !== 404) throw e; });
      if (!vm?.spec.template.spec.volumes?.some((v) => v.persistentVolumeClaim?.claimName === WRITES && !v.persistentVolumeClaim.readOnly)) continue;
      const pod = await this.kube.podOf(name);
      if (!pod) continue;
      this.installing = true;
      this.#nextInstallerScan = now + 5 * MIN;
      const text = await onPc(this.kube, name, pod.name, `& 'C:\\Program Files\\Nimbuz\\Library\\nimbuz-library.ps1' -Action Scan -Vm '${name}'`);
      const r = await this.api('inventory', JSON.parse(text.split('\n').pop()));
      this.scanned(name, r);
      this.log(`${name} installs games: ${r.received} there, ${r.created} new, ${r.missing} gone (${r.status})`);
    }
    return this.installing;
  }

  async turn(signal) {
    this.#muster(signal);
    await this.report();
    this.#heal();
    await this.#library().catch((e) => this.log(`game list: ${e.message}`));
  }

  async run(signal, every = 4000) {
    while (!signal.aborted) {
      try {
        await this.turn(signal);
        this.trouble = '';
      } catch (e) {
        if (e.message !== this.trouble) this.log('backend:', (this.trouble = e.message));
      }
      await sleep(every, null, { signal }).catch(() => {});
    }
    await Promise.all([...this.pcs.values()].map((x) => x.done));
  }
}
