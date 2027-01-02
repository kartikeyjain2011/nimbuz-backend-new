// Local development only: does for the test machines in FIXED_RIG what "nimbuz-library.ps1 -Action Run" does on a real one. The machine
// can't reach an API on a laptop, so this carries the API's orders to it, and what it sees back. Same signature, same orders.
//
//   node --env-file=.env scripts/rig-link.mjs            keep going: scan once an hour, open and close games
//   node --env-file=.env scripts/rig-link.mjs scan       one scan, sent to the API
//   node --env-file=.env scripts/rig-link.mjs install    put nimbuz-library.ps1 on the machine
//   node --env-file=.env scripts/rig-link.mjs remove     take it off again
//   node --env-file=.env scripts/rig-link.mjs seat-on    the player's account sees games only (seat-off: a desktop again)
//
// RIG_NAME: only this machine. RIG_LINK_SCAN: "later" = first scan after an hour, "off" = no scans by itself
// RIG_EXEC: a program that runs a PowerShell file on the machine as SYSTEM and prints its output.
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

if (process.env.NODE_ENV === 'production') throw new Error('For local development. On a real machine: nimbuz-library.ps1 -Action Install');
const HERE = dirname(fileURLToPath(import.meta.url));
const API = process.env.API_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4000}`;
const SECRET = process.env.INVENTORY_SECRET || process.env.STREAM_TOKEN_SECRET;
const VMS = process.env.RIG_NAME ? [process.env.RIG_NAME] : [JSON.parse(process.env.FIXED_RIG || '[]')].flat().map((r) => r.name).filter(Boolean);
const EXEC = resolve(process.env.RIG_EXEC ?? join(HERE, '../../cloud gaming/tools/launch-test/vm-exec.sh'));
const HELPER = 'C:\\Program Files\\Nimbuz\\Library\\nimbuz-library.ps1';
if (!VMS.length) throw new Error('Which machine? Set FIXED_RIG or RIG_NAME');

/** A file of deploy/agent as it is on the machine: PowerShell needs the mark at the start. */
const asInstalled = (name) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(join(HERE, '../deploy/agent', name))]);

const say = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where the machine runs. Looked up once and again after any trouble, because asking takes half a second every time. */
const pods = new Map();
async function findPod(vm) {
  const env = { ...process.env, PATH: `${process.env.HOME}/bin:${process.env.PATH}`, KUBECONFIG: process.env.KUBECONFIG ?? join(dirname(EXEC), '../../infrastructure/k8s/kubeconfig') };
  return new Promise((ok) => execFile('kubectl', ['-n', process.env.NIMBUS_TEST_NAMESPACE ?? 'gaming', 'get', 'pods', '-l', `vm.kubevirt.io/name=${vm}`, '--field-selector=status.phase=Running', '-o', 'jsonpath={.items[0].metadata.name}'], { env, timeout: 15_000 }, (e, out) => ok(e ? '' : out.trim())));
}

/** Runs PowerShell on the machine and returns what it printed. */
async function onRig(vm, script) {
  if (!pods.get(vm)) pods.set(vm, await findPod(vm));
  const pod = pods.get(vm);
  const dir = mkdtempSync(join(tmpdir(), 'rig-link-'));
  const file = join(dir, 'run.ps1');
  writeFileSync(file, `$ErrorActionPreference = 'Stop'\ntry { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch { }\ntry { ${script} } catch { "ERROR $($_.Exception.Message) (line $($_.InvocationInfo.ScriptLineNumber))" }`);
  return new Promise((ok, fail) =>
    execFile('bash', [EXEC, file], { encoding: 'utf8', timeout: 180_000, maxBuffer: 32e6, env: { ...process.env, PATH: `${process.env.HOME}/bin:${process.env.PATH}`, NIMBUS_TEST_VM: vm, ...(pod && { NIMBUS_TEST_POD: pod }) } }, (e, out, err) => {
      rmSync(dir, { recursive: true, force: true });
      if (e || !out.trim()) pods.delete(vm);
      const text = out.trim();
      if (text.startsWith('ERROR ')) return fail(new Error(text.slice(6, 400)));
      return e || !text ? fail(new Error(err.trim().split('\n').pop() || e?.message || 'the machine gave no answer')) : ok(text);
    }),
  );
}
/** kubectl in the PCs' namespace. */
const kube = (...args) =>
  new Promise((ok, fail) =>
    execFile('kubectl', ['--request-timeout=60s', '-n', process.env.NIMBUS_TEST_NAMESPACE ?? 'gaming', ...args], { env: { ...process.env, PATH: `${process.env.HOME}/bin:${process.env.PATH}`, KUBECONFIG: process.env.KUBECONFIG ?? join(dirname(EXEC), '../../infrastructure/k8s/kubeconfig') }, timeout: 300_000 }, (e, out, err) => (e ? fail(new Error(err.trim().split('\n').pop() || e.message)) : ok(out.trim()))),
  );
/** Does this PC start as new? Its own changes are thrown away at every start (deploy/temp-disk). Never true for a PC that keeps what is written. */
const startsAsNew = async (vm) => (await kube('get', 'vm', vm, '-o', 'jsonpath={.spec.runStrategy} {.spec.template.metadata.labels.nimbuz\\.com/temp-disk}')) === 'Always true';

/** The start of each PC that was made ready: by its pod, because every start has a new one. */
const ready = new Map();
async function makeReady(vm) {
  const pod = await findPod(vm);
  if (!pod) throw new Error('it is not running');
  if (ready.get(vm) === pod) return;
  pods.set(vm, pod);
  const mine = createHash('sha256').update(asInstalled('nimbuz-library.ps1')).digest('hex').toUpperCase();
  const its = await onRig(vm, `if (Test-Path '${HELPER}') { (Get-FileHash '${HELPER}' -Algorithm SHA256).Hash } else { 'none' }`);
  if (its !== mine) await commands.install(vm);
  await engine(vm).catch((e) => say(`${vm}: the stream engine stays as it is: ${e.message}`));
  const r = await helper(vm, 'Ready', await send('rigs/setup', { vm }));
  if (!r.ready) throw new Error(`not ready: ${r.problems.join('; ')}`);
  ready.set(vm, pod);
  say(`${vm}: ready (Epic ${r.epic}, Ubisoft ${r.ubisoft}, EA ${r.ea} games)${r.problems.length ? `, ${r.problems.join('; ')}` : ''}`);
}
/**
 * The stream engine of this release (RIG_ENGINE = its zip), until it is part of the shared Windows disk: a PC forgets it at every
 * start. The updater refuses while a player is connected, waits for live video, and puts the old version back when there is none.
 */
async function engine(vm) {
  const zip = process.env.RIG_ENGINE;
  if (!zip) return;
  const wanted = /(\d+\.\d+\.\d+)\.zip$/.exec(zip)?.[1];
  if (!wanted) throw new Error('RIG_ENGINE must end in its version: stream-host-1.3.0.zip');
  const now = await onRig(vm, `$p = (Get-CimInstance Win32_Service -Filter "Name='NimbusStreamService'").PathName; if ($p) { Split-Path (Split-Path $p.Trim('"')) -Leaf } else { 'none' }`);
  if (now === wanted) return;
  const file = readFileSync(zip);
  const sum = createHash('sha256').update(file).digest('hex').toUpperCase();
  const dir = 'C:\\ProgramData\\Nimbuz\\Update';
  const text = file.toString('base64');
  for (let i = 0; i < text.length; i += 80_000) {
    await onRig(vm, `$d = '${dir}'; ${i ? '' : 'if (Test-Path $d) { Remove-Item $d -Recurse -Force }; [void][IO.Directory]::CreateDirectory($d); '}[IO.File]::AppendAllText("$d\\r.b64", '${text.slice(i, i + 80_000)}'); 'ok'`);
  }
  const update = readFileSync(join(dirname(EXEC), '../../infrastructure/windows-golden/Update-NimbuzHost.ps1')).toString('base64');
  say(`${vm}:`, await onRig(vm, `$d = '${dir}'; [IO.File]::WriteAllBytes("$d\\r.zip", [Convert]::FromBase64String([IO.File]::ReadAllText("$d\\r.b64")))
    if ((Get-FileHash "$d\\r.zip" -Algorithm SHA256).Hash -ne '${sum}') { throw 'the release arrived damaged' }
    Expand-Archive "$d\\r.zip" "$d\\release" -Force
    [IO.File]::WriteAllBytes("$d\\update.ps1", [Convert]::FromBase64String('${update}'))
    try { (& "$d\\update.ps1" -BuildDirectory "$d\\release") -join ' ' } finally { Remove-Item $d -Recurse -Force }`));
}
/** A clean PC for the next player: the old one is switched off, and the cluster starts it again from the shared Windows and games. */
async function startAsNew(vm) {
  const before = await findPod(vm);
  pods.delete(vm);
  ready.delete(vm);
  await kube('delete', 'vmi', vm, '--wait=true', '--timeout=240s');
  const until = Date.now() + 300_000;
  for (;;) {
    try {
      const pod = await findPod(vm);
      if (pod && pod !== before) {
        pods.set(vm, pod);
        if ((await onRig(vm, `$u = [string](Get-CimInstance Win32_ComputerSystem).UserName; if ($u -and (Get-Process NimbuzSeat -ErrorAction SilentlyContinue)) { 'in' } else { 'not yet' }`)) === 'in') return await makeReady(vm);
      }
    } catch (e) {
      if (Date.now() > until) throw e;
    }
    if (Date.now() > until) throw new Error('it did not come back in 5 minutes');
    await sleep(3000);
  }
}
const helper = async (vm, action, order, more = '') => JSON.parse((await onRig(vm, `& '${HELPER}' -Action ${action} -Vm '${vm}'${order ? ` -Order '${Buffer.from(JSON.stringify(order)).toString('base64')}'` : ''}${more}`)).split('\n').pop());

async function send(path, body) {
  const text = JSON.stringify(body);
  const sign = createHmac('sha256', SECRET).update(text).digest('hex');
  const res = await fetch(`${API}/v1/infra/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Nimbus-Signature': `sha256=${sign}` }, body: text, signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function scan(vm) {
  const report = await helper(vm, 'Scan');
  for (const p of report.problems) say(`${vm}: scan:`, p);
  const r = await send('inventory', report);
  say(`${vm}: scan: ${r.received} installed, ${r.created} new, ${r.missing} gone, ${r.review} to review (${r.status})`);
}

const commands = {
  scan,
  async install(vm) {
    for (const [name, to] of [['nimbuz-library.ps1', HELPER], ['NimbuzSeat.cs', HELPER.replace(/[^\\]+$/, 'NimbuzSeat.cs')], ['SteamOwned.cs', HELPER.replace(/[^\\]+$/, 'SteamOwned.cs')]]) {
      const file = gzipSync(asInstalled(name)).toString('base64');
      say(
        await onRig(vm, `$f = '${to}'; [void][IO.Directory]::CreateDirectory((Split-Path $f)); $m = New-Object IO.MemoryStream
        (New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(, [Convert]::FromBase64String('${file}'))), [IO.Compression.CompressionMode]::Decompress)).CopyTo($m)
        [IO.File]::WriteAllBytes($f, $m.ToArray()); "installed $f, $($m.Length) bytes"`),
      );
    }
  },
  /** lock the player's account down, or give it its desktop back. Holds from the next Windows sign-in */
  async 'seat-on'(vm) {
    say(`${vm}:`, JSON.stringify(await helper(vm, 'SeatOn')));
  },
  async 'seat-off'(vm) {
    say(`${vm}:`, JSON.stringify(await helper(vm, 'SeatOff')));
  },
  async remove(vm) {
    say(await onRig(vm, `& '${HELPER}' -Action Uninstall; Remove-Item -LiteralPath (Split-Path '${HELPER}') -Recurse -Force; "removed"`));
  },
  async run(vm) {
    const say = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), `${vm}:`, ...a);
    say(`⇄ ${API}`);
    let nextScan = Date.now() + ({ later: 3600e3, off: Infinity }[process.env.RIG_LINK_SCAN] ?? 5e3);
    let nextWarm = Date.now() + 8e3;
    let facts = null;
    let clean = null;
    let trouble = '';
    for (;;) {
      let wait = 700;
      try {
        await makeReady(vm); // first after every start
        const { order, watch } = await send('rigs/launch', clean ? { vm, clean } : facts ? { vm, launch: facts } : { vm });
        facts = clean = null;
        if (order?.do === 'clean') {
          if (await startsAsNew(vm)) {
            const from = Date.now();
            say('session over: starting as new for the next player');
            await startAsNew(vm);
            say(`started as new in ${Math.round((Date.now() - from) / 1000)} s`);
          }
          clean = await helper(vm, 'Clean', order);
          nextWarm = Date.now();
          say(clean.clean ? 'signed out everywhere, ready for the next player' : `NOT CLEAN, kept from the next player: ${clean.left.join('; ')}`);
          wait = clean.clean ? 200 : 15_000;
        } else if (order) {
          const action = { open: 'Open', close: 'Close', reload: 'Reload' }[order.do];
          if (!action) throw new Error(`the API asks for something this link doesn't know: ${order.do}`);
          say(order.do === 'open' ? `open ${order.path} with ${order.launcher} (attempt ${order.attempt})` : order.do === 'reload' ? `load the store's sign-in again (${order.n})` : 'close what the session opened');
          const from = Date.now();
          facts = await helper(vm, action, order);
          if (order.do === 'open') say(`opened in ${((Date.now() - from) / 1000).toFixed(1)} s`);
          if (facts.error) say('refused:', facts.error);
          wait = 0;
        } else if (watch) {
          // the PC answers when something changes, at the latest after two seconds
          facts = await helper(vm, 'State', null, ' -Wait 2');
          wait = 0;
        } else if (Date.now() >= nextScan) {
          nextScan = Date.now() + 3600e3;
          await scan(vm);
        } else if (Date.now() >= nextWarm) {
          // nobody here: Steam and Epic wait at their sign-in, so the next player sees it at once
          nextWarm = Date.now() + 60e3;
          const w = await helper(vm, 'Warm');
          if (w.why) say(w.warm ? 'Steam and Epic are open at their sign-in, ready for the next player' : `not kept ready: ${w.why}`);
        }
        trouble = '';
      } catch (e) {
        if (e.message !== trouble) say('trouble:', (trouble = e.message));
        wait = 5000;
      }
      await sleep(wait);
    }
  },
};
const name = process.argv[2] ?? 'run';
if (name === 'run' || !commands[name]) {
  // tells `nimbuz.mjs status` that it's running. One loop per machine: a slow one doesn't hold up the others
  createServer((_, res) => res.end('ok')).listen(Number(process.env.RIG_LINK_PORT ?? 4010), '127.0.0.1');
  await Promise.all(VMS.map((vm) => commands.run(vm)));
} else for (const vm of VMS) await commands[name](vm);
