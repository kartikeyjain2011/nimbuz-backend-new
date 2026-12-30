/**
 * One bandwidth budget for all the streams that share a player's internet line.
 *
 * Every machine has its own rate control and sees only its own stream. Two of them on one line each take what the other
 * needs: measured on 30 December 2026, 38 Mbps arrived in total while both machines together sent about twice that, and
 * neither picture moved. The structure follows two open standards: streams of a group share one total and get a part of
 * it by weight (RFC 8699, Flow State Exchange), and they belong together only when they are seen to lose packets at the
 * same time (RFC 8382, shared bottleneck detection; simplified here to loss). RFC 8699 covers streams of one sender;
 * ours come from different machines, so what they have in common is kept here.
 *
 * What is kept is worth nothing after a few seconds. One API process keeps it in memory; several share it through Redis
 * (link.service.ts), because two streams of one line may well talk to different processes. So a group is plain JSON.
 */
export type LinkReport = {
  goodputKbps: number;
  lossPercent: number;
  targetFps: number;
  height: number;
};
/** `version` changes when the share does, so a page doesn't undo its own quicker cut with an old answer. */
export type LinkShare = { capKbps: number; version: number };

type Flow = LinkReport & {
  at: number;
  lossAt: number | null;
  coupled: boolean;
};
export type Group = {
  flows: Record<string, Flow>;
  totalKbps: number | null;
  version: number;
  changedAt: number | null;
  cleanSince: number | null;
  /** the total before the last try for more, until that has proved itself */ before:
    number | null;
  waitMs: number;
};

/** A page reports every 2 s; three misses and its part goes to the others. */
export const GONE_MS = 7_000;
/** Loss of two streams within this time counts as the same moment. */
const TOGETHER_MS = 4_000;
/** A cut needs this long to show in the numbers. What was measured before says nothing about it. */
const SETTLE_MS = 4_000;
/** A page measures the last 2 s: from here on most of a report is about the time after the change. */
const AFTER_MS = 1_500;
/** Without any loss for this long, a little more is tried. After every try that failed, twice as long. */
const CLEAN_MS = 10_000;
const LONGEST_WAIT_MS = 320_000;
const LOSSY = 3;
const CLEAN = 0.5;
/** The rest is for sound, input, repeats, and the connection that watches over the machines. */
const USABLE = 0.88;
const GROW = 1.08;
/** Less than this isn't a game any more. */
const FLOOR_KBPS = 3_000;
const MOST_KBPS = 1_000_000;

/** More frames and lines need more, but nobody can claim more than double. */
export const weight = (r: Pick<LinkReport, 'targetFps' | 'height'>) =>
  Math.min(
    2,
    (r.targetFps > 60 ? 1.4 : 1) *
      (r.height > 1440 ? 1.6 : r.height > 1080 ? 1.3 : 1),
  );

/** The group after this report, and what this stream may use. Null = it shares its line with no other, and its own control is enough. */
export function step(
  old: Group | null,
  id: string,
  r: LinkReport,
  now: number,
): { group: Group; share: LinkShare | null } {
  const g: Group = old
    ? { ...old, flows: {} }
    : {
        flows: {},
        totalKbps: null,
        version: 0,
        changedAt: null,
        cleanSince: null,
        before: null,
        waitMs: CLEAN_MS,
      };
  for (const [key, f] of Object.entries(old?.flows ?? {}))
    if (now - f.at <= GONE_MS) g.flows[key] = { ...f };
  const was = g.flows[id];
  g.flows[id] = {
    goodputKbps: r.goodputKbps,
    lossPercent: r.lossPercent,
    targetFps: r.targetFps,
    height: r.height,
    at: now,
    lossAt: r.lossPercent >= LOSSY ? now : (was?.lossAt ?? null),
    coupled: was?.coupled ?? false,
  };

  couple(g, now);
  const members = Object.values(g.flows).filter((f) => f.coupled);
  if (members.length < 2) {
    for (const f of members) f.coupled = false;
    g.totalKbps = g.cleanSince = g.before = null;
    g.waitMs = CLEAN_MS;
    return { group: g, share: null };
  }
  adjust(g, members, now);
  const me = g.flows[id];
  if (!me.coupled || g.totalKbps === null) return { group: g, share: null };
  const all = members.reduce((sum, f) => sum + weight(f), 0);
  return {
    group: g,
    share: {
      capKbps: Math.max(
        FLOOR_KBPS,
        Math.floor((g.totalKbps * weight(me)) / all),
      ),
      version: g.version,
    },
  };
}

function couple(g: Group, now: number) {
  const lossy = Object.values(g.flows).filter(
    (f) => f.lossAt !== null && now - f.lossAt <= TOGETHER_MS,
  );
  const known = Object.values(g.flows).some((f) => f.coupled);
  // a new stream joins a group that exists by losing packets too, even when the others were cut back in time
  if (lossy.length < (known ? 1 : 2)) return;
  for (const f of lossy) {
    if (f.coupled) continue;
    f.coupled = true;
    g.changedAt = null;
  }
}

function adjust(g: Group, members: Flow[], now: number) {
  const arriving = members.reduce((sum, f) => sum + f.goodputKbps, 0);
  const age = (f: Flow) =>
    g.changedAt === null ? Infinity : f.at - g.changedAt;
  const seen = members.filter((f) => age(f) >= AFTER_MS);
  if (!seen.length) return;
  const worst = Math.max(...seen.map((f) => f.lossPercent));
  if (worst >= CLEAN && g.before !== null) {
    // that was too much: back to what worked, before anyone sees it
    g.cleanSince = null;
    g.waitMs = Math.min(LONGEST_WAIT_MS, g.waitMs * 2);
    set(g, g.before, now);
    g.before = null;
    return;
  }
  if (worst >= LOSSY) {
    g.cleanSince = null;
    if (members.some((f) => age(f) < SETTLE_MS)) return; // all of them, or an old number counts twice
    // what arrives while packets are being lost is what the line carries
    const next = Math.min(
      MOST_KBPS,
      Math.max(FLOOR_KBPS * members.length, Math.round(arriving * USABLE)),
    );
    set(g, g.totalKbps === null ? next : Math.min(g.totalKbps, next), now);
    return;
  }
  if (worst >= CLEAN || g.totalKbps === null) {
    g.cleanSince = null;
    return;
  }
  g.cleanSince ??= now;
  // more only when what there is gets used: a quiet menu proves nothing about the line
  if (now - g.cleanSince < g.waitMs || arriving < g.totalKbps * 0.7) return;
  g.cleanSince = now;
  g.before = g.totalKbps;
  set(g, Math.min(MOST_KBPS, Math.round(g.totalKbps * GROW)), now);
}

function set(g: Group, totalKbps: number, now: number) {
  g.totalKbps = totalKbps;
  g.changedAt = now;
  g.version++;
}

/** The groups of one process. */
export class LinkGroups {
  private readonly groups = new Map<string, Group>();
  private sweptAt = 0;

  report(
    network: string,
    id: string,
    r: LinkReport,
    now: number,
  ): LinkShare | null {
    if (now - this.sweptAt > GONE_MS) {
      this.sweptAt = now;
      for (const [key, g] of this.groups)
        if (Object.values(g.flows).every((f) => now - f.at > GONE_MS))
          this.groups.delete(key);
    }
    const { group, share } = step(this.groups.get(network) ?? null, id, r, now);
    this.groups.set(network, group);
    return share;
  }
}

/** Streams that may share a line: the same IPv4 address, or the same IPv6 network of one home (/64). */
export function networkOf(ip: string | undefined): string {
  // this computer, whichever way it calls itself
  if (ip === '::1' || /^(::ffff:)?127\./i.test(ip ?? '')) return 'local';
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip ?? '');
  if (v4) return v4[1];
  if (!ip?.includes(':')) return ip || 'unknown';
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill(
            '0',
          ),
          ...right,
        ];
  return full
    .slice(0, 4)
    .map((p) => parseInt(p || '0', 16).toString(16))
    .join(':');
}
