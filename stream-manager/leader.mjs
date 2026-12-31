// One manager leads, the others wait. The lease in Kubernetes decides, and whoever can't renew it stops at once.
import { setTimeout as sleep } from 'node:timers/promises';

export const HOLD_S = 15;
const EVERY_MS = 4_000;
const stamp = (t = new Date()) => t.toISOString().replace('Z', '000Z');

/** One look at the lease: true = we lead now. */
export async function claim(kube, name, me, now = Date.now()) {
  const lease = await kube.lease(name);
  const mine = { holderIdentity: me, leaseDurationSeconds: HOLD_S, renewTime: stamp(new Date(now)) };
  try {
    if (!lease) {
      await kube.createLease(name, { ...mine, acquireTime: mine.renewTime, leaseTransitions: 0 });
      return true;
    }
    const s = lease.spec ?? {};
    const free = !s.holderIdentity || now - Date.parse(s.renewTime ?? 0) > (s.leaseDurationSeconds ?? HOLD_S) * 1000;
    if (s.holderIdentity !== me && !free) return false;
    const taken = s.holderIdentity === me ? {} : { acquireTime: mine.renewTime, leaseTransitions: (s.leaseTransitions ?? 0) + 1 };
    await kube.replaceLease({ ...lease, spec: { ...s, ...mine, ...taken } });
    return true;
  } catch (e) {
    if (e.status === 409) return false; // somebody was quicker
    throw e;
  }
}

export const release = async (kube, name, me) => {
  const lease = await kube.lease(name);
  if (lease?.spec?.holderIdentity === me) await kube.replaceLease({ ...lease, spec: { ...lease.spec, holderIdentity: '', renewTime: stamp(new Date(0)) } });
};

/** Waits until we lead, runs `lead(signal)`, and resolves when the lead is lost or `stop` fires. */
export async function whileLeading(kube, name, me, lead, stop, log) {
  while (!stop.aborted) {
    if (await claim(kube, name, me).catch((e) => (log(`lease: ${e.message}`), false))) break;
    await sleep(EVERY_MS, null, { signal: stop }).catch(() => {});
  }
  if (stop.aborted) return;
  const lost = new AbortController();
  const work = lead(AbortSignal.any([lost.signal, stop]));
  let sure = Date.now();
  while (!stop.aborted) {
    await sleep(EVERY_MS, null, { signal: stop }).catch(() => {});
    if (stop.aborted) break;
    const from = Date.now();
    const still = await claim(kube, name, me).catch(() => null);
    if (still) sure = from;
    // without an answer the lead holds a little less long than the others wait for it, so there are never two
    else if (still === false || Date.now() - sure > (HOLD_S - 4) * 1000) break;
  }
  lost.abort();
  await work;
  if (stop.aborted) await release(kube, name, me).catch(() => {});
}
