import type { PlanId } from '@prisma/client';
import { takesTurnsPerGame, tier } from '../common/plans';

const MIN = 60_000;

/** How long things may take, in ms. Read when a service is created, so .env and Vault values are already in place. */
export function playTimes(env: NodeJS.ProcessEnv = process.env) {
  const s = (name: string, fallback: number) => {
    const n = Number(env[name]);
    return (env[name]?.trim() && Number.isFinite(n) && n > 0 ? n : fallback) * 1000;
  };
  return {
    /** a machine is kept this long for the player whose turn it is */
    hold: s('QUEUE_READY_SECONDS', 120),
    /** seen within this time = at the waiting page; only they are given a machine (a hidden tab checks in once a minute) */
    present: s('QUEUE_PRESENT_SECONDS', 75),
    /** away longer than this = the place in line is given up */
    drop: s('QUEUE_AWAY_SECONDS', 300),
    /** a machine that isn't up by then has failed to start */
    boot: s('BOOT_TIMEOUT_SECONDS', 180),
    /** machine up, but no picture on the player's screen by then: the session is called off and costs nothing */
    connect: s('SESSION_CONNECT_SECONDS', 240),
    /** connection lost while playing: the machine waits this long for the player to come back */
    grace: s('SESSION_GRACE_SECONDS', 180),
    /** the same while they were still signing in to the store: nothing is lost there, and the machine is needed. Enough to look at a phone for a code */
    graceSignIn: s('SESSION_SIGN_IN_GRACE_SECONDS', 90),
    /** connected, but the store hasn't started the game by then: over, and it costs nothing */
    unpaid: s('SESSION_UNPAID_SECONDS', 600),
    /** the game didn't start and the player doesn't try again */
    giveUp: s('SESSION_GIVE_UP_SECONDS', 90),
    /** a machine that said nothing for this long while a game runs: nobody knows what happens on it */
    silent: s('SEAT_SILENT_SECONDS', 120),
    /** the longest a single session can be */
    longest: s('MAX_SESSION_HOURS', 8) * 3600,
    /** a player who couldn't play because of our machine keeps their old place in line for this long */
    keepPlace: s('QUEUE_KEEP_PLACE_SECONDS', 900),
  };
}
export type PlayTimes = ReturnType<typeof playTimes>;

/** The player's page checks in every 10 s; after three misses they count as away and their hours stand still. */
export const AWAY_MS = 30_000;
/** Shutting a machine down and getting it ready for the next player. */
const TURNAROUND_MS = 90_000;
/** Machines tried for one session before it's called off. */
export const MAX_BOOTS = 2;

/** Why a session ended. The database takes no others (PlaySession_endReason): a new one needs a migration. */
export const END_REASONS = [
  'user',
  'quota',
  'max_length',
  'trial_over',
  'game_not_started',
  'game_closed',
  'store_closed',
  'not_owned',
  'not_verified',
  'seat_broken',
  'seat_silent',
  'disconnected',
  'rig_lost',
  'boot_failed',
  'never_connected',
  'ended_by_team',
  'account_deleted',
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Our fault, not the player's: they may join again without losing their place. */
export const KEEPS_PLACE: readonly EndReason[] = ['boot_failed', 'never_connected', 'rig_lost'];

/** What the player is told when a session couldn't be played (the technical reason stays in the database). */
export const failMessage = (reason: string | null) =>
  reason === 'never_connected'
    ? "Your machine started, but the picture never reached you, so nothing was counted. Join again and you'll keep your place."
    : "Your machine didn't start, so nothing was counted. Join again and you'll keep your place.";

/** How long someone may hold a machine at a store's sign-in within an hour without any game coming of it. Time, not tries: whoever
 *  looks in for a moment, or whose store has said yes, isn't the one who keeps a machine from others. */
export const UNPAID_MS = 20 * MIN;
export const UNPAID_WINDOW_MS = 60 * MIN;

/* ---------- who gets a machine ---------- */

export type Waiting = { id: string; kind: string; plan: PlanId; game: string };
export type FreeRig = { name: string; tier: PlanId; /** the server and the graphics card it is on; unknown = nobody else is taken to be there */ node?: string | null; card?: string | null };
/** How many players each card has right now. */
export type CardLoad = { node: string | null; card: string | null; players: number };

/**
 * Which player gets which machine. `waiting` is in line order, `rigs` longest-free first.
 * Paying players first; a trial player only gets a machine that no paying player in line could use, and never more than
 * `trials` at once. Everyone gets the smallest machine that runs their plan, so the big ones stay free for the plans
 * that need them. Of those, the one whose graphics card has the fewest players (`loads`), then whose server has the fewest,
 * then the longest free: a card that several share while others are idle gives each of them less.
 * `onePerGame`: Standard and trial players take turns per game, so whoever is served keeps the next one of them out of
 * that game. `waiting` is then without those whose game is already being played.
 */
export function assign(waiting: readonly Waiting[], rigs: readonly FreeRig[], room: { seats: number; trials: number; onePerGame?: boolean }, loads: readonly CardLoad[] = []) {
  const free = [...rigs];
  const onNode = new Map<string, number>();
  const onCard = new Map<string, number>();
  const add = (r: { node?: string | null; card?: string | null }, n: number) => {
    if (!r.node) return;
    onNode.set(r.node, (onNode.get(r.node) ?? 0) + n);
    if (r.card) onCard.set(`${r.node} ${r.card}`, (onCard.get(`${r.node} ${r.card}`) ?? 0) + n);
  };
  for (const l of loads) add(l, l.players);
  /** smaller is better: size, players on the card, players on the server */
  const rank = (r: FreeRig) => [tier(r.tier), onCard.get(`${r.node} ${r.card}`) ?? 0, onNode.get(r.node ?? '') ?? 0];
  const before = (a: number[], b: number[]) => { const i = a.findIndex((x, k) => x !== b[k]); return i >= 0 && a[i] < b[i]; };
  const taken = new Set<string>();
  const turns: { id: string; rig: string }[] = [];
  let { seats, trials } = room;
  const serve = (p: Waiting) => {
    if (room.onePerGame && takesTurnsPerGame(p.plan) && taken.has(p.game)) return false;
    let best = -1;
    free.forEach((r, i) => {
      if (tier(r.tier) >= tier(p.plan) && (best < 0 || before(rank(r), rank(free[best])))) best = i;
    });
    if (best < 0) return false;
    const [rig] = free.splice(best, 1);
    add(rig, 1); // the next one in this round sees them already
    turns.push({ id: p.id, rig: rig.name });
    taken.add(p.game);
    seats--;
    return true;
  };
  for (const p of waiting) if (p.kind === 'main' && seats > 0) serve(p);
  for (const p of waiting) if (p.kind === 'trial' && seats > 0 && trials > 0 && serve(p)) trials--;
  return turns;
}

/* ---------- how long it takes ---------- */

export type RigLoad = {
  tier: PlanId;
  status: 'free' | 'held' | 'in_use' | 'releasing';
  statusAt: Date;
  /** what runs on it */
  session?: { trial: boolean; startedAt: Date; runningAt: Date | null; endsAt: Date | null } | null;
};

/** Typical length of a session when there are too few finished ones to tell. */
export const TYPICAL_SESSION_MS = 45 * MIN;

/** When a machine is likely to be free, in ms from now. */
export function freeIn(rig: RigLoad, now: number, typical: number, trialMs: number): number {
  if (rig.status === 'free') return 0;
  if (rig.status === 'releasing') return Math.max(5_000, rig.statusAt.getTime() + TURNAROUND_MS - now);
  return sessionLeft(rig.session, now, typical, trialMs) + TURNAROUND_MS;
}

/** How much longer a player is likely to go on, in ms. No session = their turn has come and they are about to start. */
export function sessionLeft(s: RigLoad['session'], now: number, typical: number, trialMs: number): number {
  if (!s) return typical;
  const hardEnd = s.endsAt ? Math.max(0, s.endsAt.getTime() - now) : Infinity;
  if (s.trial) return Math.min(hardEnd, trialMs);
  const elapsed = now - (s.runningAt ?? s.startedAt).getTime();
  // someone who has already played longer than usual may still go on for a while
  return Math.min(hardEnd, Math.max(typical - elapsed, typical / 4));
}

/**
 * Expected wait for everyone in line, in ms: plays the line forward on the machines that exist, each one free when its
 * current session is due to end. Null = no machine in this region can run that plan.
 * `games`: when each game that is being played should be free again, for those who take turns per game; left out = no such rule.
 */
export function estimateWaits(line: readonly Waiting[], rigs: readonly RigLoad[], opts: { now: number; typical: number; trialMs: number; maxTrials: number; seats: number; games?: ReadonlyMap<string, number> }) {
  const { now, typical, trialMs } = opts;
  const pool = rigs
    .map((r) => ({ tier: tier(r.tier), at: freeIn(r, now, typical, trialMs), trial: !!r.session?.trial }))
    .sort((a, b) => a.at - b.at)
    .slice(0, Math.max(0, opts.seats));
  const slots = Array.from({ length: opts.maxTrials }, () => 0);
  pool.filter((r) => r.trial).forEach((r, i) => i < slots.length && (slots[i] = r.at));

  const waits = new Map<string, number | null>();
  const next = (plan: PlanId) =>
    pool.reduce<(typeof pool)[number] | null>((best, r) => (r.tier >= tier(plan) && (!best || r.at < best.at || (r.at === best.at && r.tier < best.tier)) ? r : best), null);
  const games = opts.games && new Map(opts.games);
  const gameAt = (p: Waiting) => (games && takesTurnsPerGame(p.plan) ? (games.get(p.game) ?? 0) : 0);
  for (const kind of ['main', 'trial']) {
    const length = kind === 'trial' ? trialMs : typical;
    const left = line.filter((x) => x.kind === kind);
    while (left.length) {
      // whoever can start first is next: someone waiting for their game doesn't hold up the players behind them
      let first: { i: number; at: number; rig: (typeof pool)[number]; slot: number } | null = null;
      const looked = new Set<string>();
      for (let i = 0; i < left.length; i++) {
        const p = left[i];
        const same = `${p.plan} ${games ? p.game : ''}`;
        if (looked.has(same)) continue; // never before the one in front of them
        looked.add(same);
        const rig = next(p.plan);
        if (!rig || (kind === 'trial' && !slots.length)) continue;
        const slot = kind === 'trial' ? slots.indexOf(Math.min(...slots)) : -1;
        const at = Math.max(rig.at, gameAt(p), slot < 0 ? 0 : slots[slot]);
        if (!first || at < first.at) first = { i, at, rig, slot };
      }
      if (!first) break;
      const { i, at, rig, slot } = first;
      const [p] = left.splice(i, 1);
      waits.set(p.id, at);
      rig.at = at + length + TURNAROUND_MS;
      if (slot >= 0) slots[slot] = at + length;
      games?.set(p.game, Math.max(games.get(p.game) ?? 0, at + length));
    }
    for (const p of left) waits.set(p.id, null);
  }
  return waits;
}

export const toMinutes = (ms: number | null) => (ms === null ? null : Math.max(1, Math.round(ms / MIN)));

/* ---------- small helpers ---------- */

/** Runs one job per key at a time. Calls that arrive meanwhile share a single run that starts afterwards. */
export class Turns {
  private readonly running = new Map<string, Promise<unknown>>();
  private readonly next = new Map<string, Promise<unknown>>();

  run<T>(key: string, job: () => Promise<T>): Promise<T> {
    const waiting = this.next.get(key) as Promise<T> | undefined;
    if (waiting) return waiting;
    const current = this.running.get(key);
    if (!current) return this.start(key, job);
    const later = current.then(
      () => this.start(key, job),
      () => this.start(key, job),
    );
    this.next.set(key, later);
    return later;
  }

  private start<T>(key: string, job: () => Promise<T>): Promise<T> {
    this.next.delete(key);
    const p = job().finally(() => this.running.get(key) === p && this.running.delete(key));
    this.running.set(key, p);
    return p;
  }
}
