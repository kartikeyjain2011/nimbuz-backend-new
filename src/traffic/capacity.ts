/** One player asking for a machine: when, and for how long they keep it (seconds; null = they never got one). */
export type Arrival = { at: number; hold: number | null; person: string };
export type Capacity = {
  /** machines with which nobody would have waited */
  forNoWait: number;
  /** machines with which `share` percent would have waited no longer than `waitMinutes` */
  forWait: number;
  /** the same, as it was in this period: how long people would have waited with the machines there are now */
  withMachinesNow: { machines: number; waitedLongerPercent: number; longestWaitMinutes: number | null } | null;
};

const RETRY_MS = 30 * 60_000;

/** Someone who gave up and came back within half an hour is one player with one wish, not two. */
export function withoutRetries(list: Arrival[]): Arrival[] {
  const next = new Map<string, number>();
  const out: Arrival[] = [];
  for (const a of [...list].sort((x, y) => y.at - x.at)) {
    const later = next.get(a.person);
    next.set(a.person, a.at);
    if (a.hold === null && later !== undefined && later - a.at <= RETRY_MS) continue;
    out.push(a);
  }
  return out.reverse();
}

/** Everyone who came, served by `machines` machines, first come first served: each one's wait in seconds. */
export function replay(arrivals: Required<{ at: number; hold: number }>[], machines: number, turnaround: number): number[] {
  if (machines < 1) return arrivals.map(() => Infinity);
  const free: number[] = []; // a heap: the moment each machine in use is free again, the earliest on top
  const down = (i: number) => {
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      const least = r < free.length && free[r] < free[l] ? r : l;
      if (l >= free.length || free[i] <= free[least]) return;
      [free[i], free[least]] = [free[least], free[i]];
      i = least;
    }
  };
  return arrivals.map(({ at, hold }) => {
    const start = free.length < machines ? at : Math.max(at, free[0]);
    const until = start + (hold + turnaround) * 1000;
    if (free.length < machines) {
      let i = free.push(until) - 1;
      for (let up = (i - 1) >> 1; i > 0 && free[i] < free[up]; i = up, up = (i - 1) >> 1) [free[i], free[up]] = [free[up], free[i]];
    } else {
      free[0] = until;
      down(0);
    }
    return (start - at) / 1000;
  });
}

const longerThan = (waits: number[], seconds: number) => waits.filter((w) => w > seconds).length / waits.length;

/**
 * How many machines would have been enough for the people who really came. Their arrivals are played again with 1, 2, 3 …
 * machines. Those who left or were turned away are counted with a typical session, because they wanted one.
 */
export function capacity(list: Arrival[], opts: { typicalSeconds: number; turnaroundSeconds: number; waitMinutes: number; share: number; machinesNow: number }): Capacity | null {
  const arrivals = withoutRetries(list).map((a) => ({ at: a.at, hold: a.hold ?? opts.typicalSeconds }));
  if (!arrivals.length) return null;
  const least = (enough: (waits: number[]) => boolean) => {
    let [low, high] = [1, arrivals.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (enough(replay(arrivals, mid, opts.turnaroundSeconds))) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const limit = opts.waitMinutes * 60;
  const now = opts.machinesNow > 0 ? replay(arrivals, opts.machinesNow, opts.turnaroundSeconds) : null;
  return {
    forNoWait: least((w) => w.every((x) => x <= 0)),
    forWait: least((w) => longerThan(w, limit) <= 1 - opts.share / 100 + 1e-9),
    withMachinesNow: now && { machines: opts.machinesNow, waitedLongerPercent: Math.round(longerThan(now, limit) * 1000) / 10, longestWaitMinutes: Math.round(now.reduce((a, b) => Math.max(a, b), 0) / 6) / 10 },
  };
}
