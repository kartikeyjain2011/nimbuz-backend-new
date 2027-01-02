// One player PC: made ready after every start, given its orders, watched while someone plays, and started as new for the next one.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { onPc } from './guest.mjs';

const LIBRARY = 'C:\\Program Files\\Nimbuz\\Library\\';
const UPDATE = 'C:\\ProgramData\\Nimbuz\\Update';
export const NOTE = 'nimbuz.com/ready';
const sha = (b) => createHash('sha256').update(b).digest('hex').toUpperCase();
const HOUR = 3600e3;
/** An empty PC that doesn't answer for this long is started as new, and not again before the second time is over. */
const SILENT_MS = 180e3;
const AGAIN_MS = 600e3;
/** While somebody plays the PC looks by itself and answers when something happens, at the latest after this many seconds. Between two looks
 *  nobody looks for a second: the longer one is, the less often that happens, and the less the game has to share its processors. */
const LOOK_S = 8;
const WAKE = "[IO.File]::WriteAllText('C:\\ProgramData\\Nimbuz\\Library\\wake.txt', ''); 'ok'";
/** What the backend can ask for, and the helper's word for it. Anything else is an error: an order nobody knows must never be taken for "close". */
const ACTIONS = { open: 'Open', close: 'Close', reload: 'Reload' };
/** Which graphics card a PC's share is on: the address of the share without its last two numbers. A card has several such addresses. */
const CARD = "for v in $(env | sed -n 's/^MDEV_PCI_RESOURCE_[^=]*=//p' | tr ',' ' '); do readlink -f /sys/bus/mdev/devices/$v; done";
export const cardOf = (text) => /([0-9a-f]{4}:[0-9a-f]{2}):[0-9a-f]{2}\.[0-9a-f]\/[0-9a-f-]{36}\s*$/m.exec(text)?.[1] ?? null;

export class Pc {
  state = 'starting';
  trouble = '';
  resets = 0;
  repairs = 0;
  lastResetSeconds = null;
  answeredAt = 0;
  /** where it is in the cluster, and since when it runs */
  ip = null;
  node = null;
  card = null;
  startedAt = 0;
  /** Steam and Epic are at their sign-in. Without that no player gets it, unless it is the stores that are down (Crew) */
  storesReady = false;
  /** since when they don't get there, and what is missing */
  coldAt = null;
  cold = '';
  /** taken out for a moment: gets no player */
  withdrawn = false;
  /** what it does next when nobody is on it: 'fresh' = start as new, 'scan' = look for new games, 'fresh-scan' = both */
  wants = null;
  /** asked before an empty PC is started as new. False = a player has it */
  withdraw = async () => true;
  /** may it be used although its stores didn't open? */
  anyway = () => false;
  #pod = null;
  #facts = null;
  #clean = null;
  #idle = false;
  /** an order that came while the PC was looking by itself: carried out next */
  #early = null;
  #nextCard = 0;
  #silentSince = null;
  #repairedAt = -Infinity;
  #nextScan;
  #nextWarm;

  /**
   * `files`: the helper programs. `engine`: { version, zip, updater }, or null = the PC keeps what its Windows has.
   * `backend`: which one it is prepared for; another one has other secrets. `slot`: lets a few PCs prepare themselves at a time.
   */
  constructor({ name, kube, api, files, engine = null, log, now = Date.now, scanAfter = HOUR, backend = '', slot = (job) => job(), onScan = () => {}, spread = 0 }) {
    Object.assign(this, { name, kube, api, files, engine, log: (...a) => log(name, ...a), now, slot, onScan });
    this.#nextScan = now() + scanAfter;
    this.#nextWarm = now() + 8e3 + Math.random() * spread;
    this.release = sha(JSON.stringify([backend, Object.entries(files).map(([n, b]) => [n, sha(b)]), engine && [engine.version, sha(engine.zip)]])).slice(0, 16);
  }

  takesPlayers = () => (this.state === 'playing' || (this.state === 'free' && (this.storesReady || this.anyway()))) && !this.withdrawn && this.now() - this.answeredAt < 60e3;
  coldFor = () => (this.coldAt === null ? 0 : this.now() - this.coldAt);

  /** Only a PC that forgets everything at every start may be touched: never golden, never one that keeps its disk. */
  async #mine() {
    const { spec } = await this.kube.vm(this.name);
    if (spec.runStrategy !== 'Always' || spec.template.metadata?.labels?.['nimbuz.com/temp-disk'] !== 'true') throw new Error('not a disposable player PC: it is left alone');
  }

  #ps = (script) => onPc(this.kube, this.name, this.#pod.name, script);
  async #helper(action, order, more = '') {
    const text = await this.#ps(`& '${LIBRARY}nimbuz-library.ps1' -Action ${action} -Vm '${this.name}'${order ? ` -Order '${Buffer.from(JSON.stringify(order)).toString('base64')}'` : ''}${more}`);
    return JSON.parse(text.split('\n').pop());
  }

  async ready() {
    const pod = await this.kube.podOf(this.name);
    if (!pod) throw new Error('it is not running');
    if (this.#pod?.uid === pod.uid) return;
    if (this.state === 'free') this.state = 'preparing'; // it started again by itself
    await this.#mine();
    this.#pod = pod;
    this.ip = pod.ip;
    this.node = pod.node ?? null;
    this.card = null; // every start may bring it to another one
    this.#nextCard = 0;
    this.startedAt = pod.startedAt;
    try {
      // whoever led before us has prepared it, and somebody may be playing on it: nothing is done twice. The stores were fine then
      if (pod.notes[NOTE] === this.release) {
        this.storesReady = true;
        return this.log('taken over as it is');
      }
      this.state = 'preparing';
      this.storesReady = false;
      this.#nextWarm = this.now();
      await this.slot(async () => {
        await this.#install();
        await this.#installEngine().catch((e) => this.log(`the stream engine stays as it is: ${e.message}`));
        const r = await this.#helper('Ready', await this.api('rigs/setup', { vm: this.name, ...(pod.ip && { ip: pod.ip }) }));
        // one game that isn't there is no reason to keep a PC from everyone. Anything else is
        const bad = r.problems.filter((p) => !/^(Epic|Ubisoft|EA|seat): /.test(p));
        if (!r.ready && (!r.address || bad.length)) throw new Error(`not ready: ${(bad.length ? bad : r.problems).join('; ')}`);
        await this.kube.annotatePod(pod.name, { [NOTE]: this.release });
        this.log(`ready (Epic ${r.epic}, Ubisoft ${r.ubisoft}, EA ${r.ea} games)${r.problems.length ? `, ${r.problems.join('; ')}` : ''}`);
      });
    } catch (e) {
      this.#pod = null;
      throw e;
    }
  }

  /**
   * Waits for a look. An order that comes meanwhile (the player has ended the session, wants the sign-in once more, or tries again)
   * doesn't wait for its end: the PC is woken, and it is carried out next. Some orders are only handed out once, so it is kept.
   */
  async #attend(look) {
    let over = false;
    const done = look.then(() => (over = true), () => (over = true));
    for (;;) {
      await Promise.race([done, sleep(1000)]);
      if (over) return look;
      const said = await this.api('rigs/launch', { vm: this.name }).catch(() => null);
      if (said?.order) this.#early = said;
      if (over) return look;
      if (said && (said.order || !said.watch)) {
        await this.#ps(WAKE).catch(() => {});
        return look;
      }
    }
  }

  /** Nobody has to wait for this, and a PC without it can be used all the same. */
  async #locate() {
    if (this.card || this.now() < this.#nextCard) return;
    this.#nextCard = this.now() + 60e3;
    this.card = cardOf(await this.kube.exec(this.#pod.name, 'compute', ['bash', '-c', CARD], '').catch(() => ''));
  }

  /** Nobody is here: Steam and Epic wait at their sign-in, so the next player sees it at once. */
  async #openStores() {
    this.#nextWarm = this.now() + 60e3;
    let w;
    try {
      w = await this.#helper('Warm');
    } catch (e) {
      // the look itself failed. Counted like a store that doesn't open: should that happen on every PC, they all stay in use (Crew)
      this.storesReady = false;
      this.coldAt ??= this.now();
      this.cold = e.message;
      throw e;
    }
    this.storesReady = !!w.warm;
    this.cold = w.warm ? '' : w.why;
    if (w.warm) this.coldAt = null;
    else {
      this.coldAt ??= this.now();
      this.#nextWarm = this.now() + 15e3;
    }
    if (w.why) this.log(w.warm ? 'Steam and Epic are open at their sign-in, ready for the next player' : `not kept ready: ${w.why}`);
  }

  async #install() {
    const main = `${LIBRARY}nimbuz-library.ps1`;
    const its = await this.#ps(`if (Test-Path '${main}') { (Get-FileHash '${main}' -Algorithm SHA256).Hash } else { 'none' }`);
    if (its === sha(this.files['nimbuz-library.ps1'])) return;
    for (const [name, body] of Object.entries(this.files))
      await this.#ps(`$f = '${LIBRARY}${name}'; [void][IO.Directory]::CreateDirectory((Split-Path $f)); $m = New-Object IO.MemoryStream
        (New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(, [Convert]::FromBase64String('${gzipSync(body).toString('base64')}'))), [IO.Compression.CompressionMode]::Decompress)).CopyTo($m)
        [IO.File]::WriteAllBytes($f, $m.ToArray()); 'ok'`);
    this.log('helper installed');
  }

  /** The updater on the PC refuses while a player is connected, waits for live video, and goes back by itself without any. */
  async #installEngine() {
    if (!this.engine) return;
    const now = await this.#ps(`$p = (Get-CimInstance Win32_Service -Filter "Name='NimbusStreamService'").PathName; if ($p) { Split-Path (Split-Path $p.Trim('"')) -Leaf } else { 'none' }`);
    if (now === this.engine.version) return;
    const text = this.engine.zip.toString('base64');
    for (let i = 0; i < text.length; i += 80_000)
      await this.#ps(`$d = '${UPDATE}'; ${i ? '' : 'if (Test-Path $d) { Remove-Item $d -Recurse -Force }; [void][IO.Directory]::CreateDirectory($d); '}[IO.File]::AppendAllText("$d\\r.b64", '${text.slice(i, i + 80_000)}'); 'ok'`);
    this.log(await this.#ps(`$d = '${UPDATE}'; [IO.File]::WriteAllBytes("$d\\r.zip", [Convert]::FromBase64String([IO.File]::ReadAllText("$d\\r.b64")))
      if ((Get-FileHash "$d\\r.zip" -Algorithm SHA256).Hash -ne '${sha(this.engine.zip)}') { throw 'the release arrived damaged' }
      Expand-Archive "$d\\r.zip" "$d\\release" -Force
      [IO.File]::WriteAllBytes("$d\\update.ps1", [Convert]::FromBase64String('${Buffer.from(this.engine.updater).toString('base64')}'))
      try { (& "$d\\update.ps1" -BuildDirectory "$d\\release") -join ' ' } finally { Remove-Item $d -Recurse -Force }`));
  }

  /** Switched off, and started again by the cluster from the shared Windows and games. */
  async startAsNew(signal) {
    await this.#mine();
    const from = this.now();
    const before = (await this.kube.vmi(this.name))?.metadata.uid;
    this.state = 'resetting';
    this.#pod = null;
    this.#early = null;
    this.storesReady = false;
    this.coldAt = null;
    this.cold = '';
    // somebody wanted it to start as new, and a player came first: this is that start
    if (this.wants?.startsWith('fresh')) this.wants = this.wants === 'fresh-scan' ? 'scan' : null;
    await this.kube.deleteVmi(this.name);
    for (const until = this.now() + 420e3; ; ) {
      await sleep(3000, null, { signal });
      let why = 'it did not come back in 7 minutes';
      try {
        const vmi = await this.kube.vmi(this.name);
        if (vmi && vmi.metadata.uid !== before && vmi.status?.phase === 'Running') {
          const pod = await this.kube.podOf(this.name);
          const up = pod && (await onPc(this.kube, this.name, pod.name, "$u = [string](Get-CimInstance Win32_ComputerSystem).UserName; if ($u -and (Get-Process NimbuzSeat -ErrorAction SilentlyContinue)) { 'in' } else { 'not yet' }"));
          if (up === 'in') {
            await this.ready();
            break;
          }
        }
      } catch (e) {
        why = e.message;
      }
      if (this.now() > until) throw new Error(why);
    }
    this.resets++;
    this.lastResetSeconds = Math.round((this.now() - from) / 1000);
    this.log(`started as new in ${this.lastResetSeconds} s`);
  }

  /** One turn. Returns how long to wait before the next. */
  async turn(signal) {
    await this.ready();
    await this.#locate();
    const said = this.#early ?? (await this.api('rigs/launch', { vm: this.name, ...(this.#clean ? { clean: this.#clean } : this.#facts ? { launch: this.#facts } : {}) }));
    this.#early = null;
    const { order, watch } = said;
    this.#facts = this.#clean = null;
    this.#idle = !order && !watch;
    if (order?.do === 'clean') {
      this.log('session over: starting as new for the next player');
      await this.startAsNew(signal);
      this.#clean = await this.#helper('Clean', order);
      // before the backend hears that it is clean: from then on a player can get it
      if (this.#clean.clean) await this.#openStores().catch((e) => this.log(`the stores: ${e.message}`));
      this.log(this.#clean.clean ? 'signed out everywhere, ready for the next player' : `NOT CLEAN, kept from the next player: ${this.#clean.left.join('; ')}`);
      return this.#clean.clean ? 200 : 15_000;
    }
    if (order) {
      const action = ACTIONS[order.do];
      if (!action) throw new Error(`the backend asks for something this manager doesn't know: ${order.do}`);
      this.state = 'playing';
      this.log(order.do === 'open' ? `open ${order.path} with ${order.launcher} (attempt ${order.attempt})` : order.do === 'reload' ? `load the store's sign-in again (${order.n})` : 'close what the session opened');
      this.#facts = await this.#helper(action, order);
      if (this.#facts.error) this.log('refused:', this.#facts.error);
      return 0;
    }
    if (watch) {
      this.state = 'playing';
      // it answers at the moment something changes: the game or the store is closed, somebody has signed in, a program starts
      this.#facts = await this.#attend(this.#helper('State', null, ` -Wait ${LOOK_S}`));
      return 0;
    }
    this.state = 'free';
    if (this.wants === 'fresh' || this.wants === 'fresh-scan') {
      const then = this.wants === 'fresh-scan' ? 'scan' : null;
      this.wants = null;
      if (!(await this.withdraw())) return 700;
      try {
        await this.startAsNew(signal);
        await this.#openStores().catch((e) => this.log(`the stores: ${e.message}`));
        this.wants = then;
      } finally {
        this.withdrawn = false;
      }
      return 200;
    }
    if (this.wants === 'scan' || this.now() >= this.#nextScan) {
      this.wants = null;
      this.#nextScan = this.#nextScan === Infinity ? Infinity : this.now() + HOUR;
      const r = await this.api('inventory', await this.#helper('Scan'));
      this.onScan(this.name, r);
      this.log(`scan: ${r.received} installed, ${r.created} new, ${r.missing} gone (${r.status})`);
    } else if (this.now() >= this.#nextWarm) {
      await this.#openStores();
    }
    return 700;
  }

  /** An empty PC that stopped answering is started as new. With a player on it, or without word from the API, it never is. */
  async repair(signal) {
    const now = this.now();
    this.#silentSince ??= now;
    if (!this.#idle || now - this.#silentSince < SILENT_MS || now - this.#repairedAt < AGAIN_MS) return;
    const { order, watch } = await this.api('rigs/launch', { vm: this.name });
    if (order || watch) return void (this.#idle = false);
    if (!(await this.withdraw())) return;
    this.#repairedAt = now;
    this.repairs++;
    this.log(`silent for ${Math.round((now - this.#silentSince) / 1000)} s with nobody on it: starting it as new`);
    try {
      await this.startAsNew(signal);
    } finally {
      this.withdrawn = false;
    }
  }

  async run(signal) {
    while (!signal.aborted) {
      let wait;
      try {
        wait = await this.turn(signal);
        this.trouble = '';
        this.answeredAt = this.now();
        this.#silentSince = null;
      } catch (e) {
        if (signal.aborted) break;
        if (e.message !== this.trouble) this.log('trouble:', (this.trouble = e.message));
        if (this.state !== 'playing') this.state = 'trouble';
        wait = 5000;
        if (e.name !== 'ApiError') await this.repair(signal).catch((x) => !signal.aborted && this.log('could not repair it:', x.message));
      }
      await sleep(wait, null, { signal }).catch(() => {});
    }
  }
}
