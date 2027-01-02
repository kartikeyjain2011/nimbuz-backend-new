/**
 * What the machine sees while a game is being opened (deploy/agent/nimbuz-library.ps1). Only facts: what they mean is
 * decided here, in one place that can be tested.
 */
export type LaunchFacts = {
  id: string;
  attempt: number;
  /** the machine refused or couldn't do it */
  error?: string | null;
  launcherUp?: boolean;
  /** null = this launcher doesn't tell */
  signedIn?: boolean | null;
  /** it was open and isn't any more, or someone was signed in and isn't any more: for how many seconds */
  launcherGone?: number;
  signedOut?: number;
  /** the launcher waits for the player: to accept an `agreement`, or another `question`. `setup` = it installs what the game needs first,
   *  `account` = the game went on to a second store, which wants its own sign-in */
  asks?: 'agreement' | 'question' | 'setup' | 'account' | null;
  /** how long the store has been at the game's installers without a break. The machine runs them beforehand, so this takes seconds */
  installing?: number;
  /** that second store, and how long it has been gone without starting the game */
  second?: string | null;
  secondGone?: number;
  /** the launcher is downloading or updating the game */
  updating?: boolean;
  /** the game's program, from the library: `EpicGames\GTAV\GTA5.exe` */
  program?: string | null;
  /** the game was started by its launcher, which checks the licence. false = someone opened it past the launcher */
  byLauncher?: boolean | null;
  /** programs the machine stopped since it last reported: other games, or this one opened past its launcher */
  blocked?: string[];
  /** a program of another game on the library that couldn't be stopped, while this one isn't running */
  other?: string | null;
  /** how long that program has been running */
  aliveSeconds?: number;
  /** it ran and is gone: how long it ran, and since when it is gone */
  ranSeconds?: number | null;
  goneSeconds?: number | null;
  /** what is wrong with the lock on this machine: `desktop` runs, `rules` are off, `shell` is gone, or a forbidden program */
  broken?: string[];
  /** the store's launcher itself says whether the signed-in account owns this game. Null = it hasn't said */
  owned?: boolean | null;
  /** products on this library the account owns, when the launcher keeps a full list. Never anything we don't have installed */
  library?: string[] | null;
  /** some of them, when the list may not be complete: these are owned, nothing is said about the others */
  owns?: string[] | null;
  /** the session is over and everything it opened is closed */
  cleaned?: boolean;
  /** how often the store's sign-in was loaded again. Missing = this PC's helper can't do that yet */
  reloads?: number;
  /** what Windows refused to start for the player, all of this session: { list: [{ program, place, times, by, signed }], more }. Not checked
   *  before attempts.rules.ts reads it: a mistake in it must never cost anyone their game */
  refused?: unknown;
  /** the stream program isn't the one this PC was started with: { from, to } */
  streamChanged?: unknown;
  /** the PC's clock jumped since the session began: `{ seconds, now }`, its own time now in milliseconds */
  clockJump?: unknown;
};

export type LaunchStateName = 'queued' | 'opening' | 'sign_in' | 'starting' | 'running' | 'closed' | 'failed';
export type Launch = { state: LaunchStateName; attempt: number; needs: string | null; openedSeconds: number; signInSeconds: number; /** the player's page is still open */ there: boolean; /** this launcher says whether someone is signed in */ tells: boolean };
export type Step = { state: LaunchStateName; reason?: LaunchFailure; again?: boolean };

export type LaunchFailure = 'refused' | 'not_installed' | 'launcher_missing' | 'no_desktop' | 'launcher_did_not_open' | 'no_sign_in' | 'did_not_start' | 'closed_at_once' | 'other_game' | 'not_clean' | 'not_locked' | 'not_owned' | 'second_closed' | 'store_closed' | 'signed_out';

/** Steam and Epic say whether someone is signed in. The others don't, so nothing is claimed about them. */
export const tellsSignIn = (launcher: string) => launcher === 'steam' || launcher === 'epic';

/** Is this program in that folder? Paths on the library, compared the way Windows does. */
export const isInside = (program: string | null | undefined, folder: string) => !!program && program.toLowerCase().startsWith(folder.toLowerCase().replace(/\\+$/, '') + '\\');

const REFUSALS: Record<string, LaunchFailure> = { link_refused: 'refused', not_installed: 'not_installed', launcher_missing: 'launcher_missing', no_desktop: 'no_desktop', not_clean: 'not_clean', not_locked: 'not_locked' };

/** A program that lives this long has started; before that it may still be the game's own launcher checking something. */
const STARTED_S = 8;
/** Gone after less than this = it never really started. The first start of a game after the machine came up can do that
 *  (seen: 15 s). Longer than this, someone may well have quit it, and wouldn't want it back. */
const AT_ONCE_S = 20;
/** Gone this long = closed, and the session ends. The machine reports the exit by itself, so the player sees the end about
 *  this long after it. A game that opens itself again to apply a setting starts its new program before the old one is gone or
 *  right after; one that goes through a second launcher for it (`needs`) takes longer. */
const RESTART_S = 2;
const RESTART_THROUGH_LAUNCHER_S = 6;
/** Rockstar's, EA's and Ubisoft's launchers start the game a second time, in their own time. Longer while the player signs in there. */
const HANDOVER_S = 90;
const HANDOVER_SIGN_IN_S = 300;
const LAUNCHER_S = 60;
const SIGN_IN_S = 300;
const START_S = 240;
/** The player closed the store or signed out before the game ran. A store that updates itself is back sooner. */
const STORE_GONE_S = 1;
const SIGNED_OUT_S = 1;
/** The second store may open itself anew after an update of its own. Rockstar's renews itself at nearly every start here, because a PC
 *  forgets it again, and is away for longer. */
const SECOND_S = 8;
const SECOND_ROCKSTAR_S = 45;
/** Longer than this at the installers, and the store waits for something that never comes. Seen on 25 December 2026: one that
 *  wanted administrator rights, which a player doesn't have. */
const INSTALLING_S = 60;

/**
 * Did the store let this account start the game? Its launcher only starts what the account may play. On a locked seat nothing
 * else can start one; when it can be seen that something else did (`byLauncher` false), or nobody is signed in, it doesn't count.
 */
export const storeStartedIt = (f: LaunchFacts) => !!f.program && f.byLauncher !== false && f.signedIn !== false;

/** The next state of a launch. `again` = open the game once more: done a single time, and only when it closed at once. */
export function nextStep(l: Launch, f: LaunchFacts): Step {
  if (f.error) return { state: 'failed', reason: REFUSALS[f.error] ?? 'refused' };

  // once the store has started the game, the game is the session: closing the store or signing out of it changes nothing until
  // the game is closed too. One that opens itself again to apply a setting gets the time for that
  const playing = !!f.program && f.byLauncher !== false;
  const restart = l.needs ? RESTART_THROUGH_LAUNCHER_S : RESTART_S;
  const reopening = typeof f.ranSeconds === 'number' && (f.goneSeconds ?? 0) < restart;
  if (!playing && !reopening) {
    // one who closed the store while playing and the game now closed the game: that is what they hear
    const played = typeof f.ranSeconds === 'number';
    if ((f.launcherGone ?? 0) >= STORE_GONE_S) return played ? { state: 'closed' } : { state: 'closed', reason: 'store_closed' };
    if ((f.signedOut ?? 0) >= SIGNED_OUT_S) return played ? { state: 'closed' } : { state: 'closed', reason: 'signed_out' };
  }

  if (playing) return { state: l.state === 'running' || (f.aliveSeconds ?? 0) >= STARTED_S ? 'running' : 'starting' };

  // the store's own answer: nothing to wait for
  if (f.owned === false) return { state: 'failed', reason: 'not_owned' };

  // never take another game for the one that was asked for
  if (f.other) return { state: 'failed', reason: 'other_game' };

  if (typeof f.ranSeconds === 'number') {
    // one that was only there for a moment and belongs to a second store as well has gone to that store, which starts it again. It
    // doesn't matter that it was called "running" before: some take ten seconds to go there
    const handsOver = !!l.needs && f.ranSeconds < AT_ONCE_S;
    const wait = handsOver ? (f.asks === 'account' ? HANDOVER_SIGN_IN_S : HANDOVER_S) : restart;
    if ((f.goneSeconds ?? 0) < wait) return { state: l.state === 'running' && !handsOver ? 'running' : 'starting' };
    // nobody is watching: don't open a game for an empty chair. They can open it again when they're back
    if (f.ranSeconds >= AT_ONCE_S || !l.there) return { state: 'closed' };
    return l.attempt < 2 ? { state: 'opening', again: true } : { state: 'failed', reason: 'closed_at_once' };
  }

  if (f.signedIn === false && f.launcherUp) return l.signInSeconds >= SIGN_IN_S ? { state: 'failed', reason: 'no_sign_in' } : { state: 'sign_in' };
  // closed before it started the game: they can try again right away instead of waiting for nothing
  if (f.second && (f.secondGone ?? 0) >= (f.second === 'rockstar' ? SECOND_ROCKSTAR_S : SECOND_S)) return { state: 'failed', reason: 'second_closed' };
  if ((f.installing ?? 0) >= INSTALLING_S) return { state: 'failed', reason: 'did_not_start' };
  // the player's answer or a download takes as long as it takes; a session without a game ends by itself anyway
  if (f.updating || f.asks) return { state: 'starting' };
  // the clock for the game starts once the player is signed in
  const waited = l.openedSeconds - l.signInSeconds;
  if (!f.launcherUp) return waited >= LAUNCHER_S ? { state: 'failed', reason: 'launcher_did_not_open' } : { state: 'opening' };
  if (l.tells && typeof f.signedIn !== 'boolean' && waited < LAUNCHER_S) return { state: 'opening' }; // it is still finding out
  return waited >= START_S ? { state: 'failed', reason: 'did_not_start' } : { state: 'starting' };
}

/** The sign-in can be loaded again this often: Epic's takes five seconds, and every load is one more visit to its robot check. */
export const RELOAD_EVERY_S = 15;
type Reloads = { state: LaunchStateName; reloadsAsked: number; reloadsDone: number | null; signedInAt: Date | null };
/** Can the player load the store's sign-in again right now? Only while that sign-in is open and nobody has used it, and on a PC that can do it. */
export const reloadAnswer = (l: Reloads, secondsSinceLast: number | null): 'yes' | 'not_now' | 'too_soon' => {
  if (l.state !== 'sign_in' || l.signedInAt || l.reloadsDone === null) return 'not_now';
  // asked and not done yet counts as "too soon" as well; should the PC never do it, the player can ask again
  return secondsSinceLast !== null && secondsSinceLast < RELOAD_EVERY_S ? 'too_soon' : 'yes';
};

/** For the player: one sentence, and what they can do. */
export function launchMessage(state: LaunchStateName, reason: string | null, launcher: string, title: string, other?: string | null, tells = true, asks?: string | null, verified = false, second = 'another store'): string {
  switch (state) {
    case 'queued':
      return `Getting ${title} ready.`;
    case 'opening':
      return `Opening ${launcher}…`;
    case 'sign_in':
      return `Sign in to your own ${launcher} account in this window. ${launcher === 'Steam' ? 'Safest: scan the QR code with the Steam app, then you type no password here. ' : ''}${title} starts right after.`;
    case 'starting':
      if (asks === 'agreement') return `${launcher} asks you to accept the licence agreement of ${title}. Press Accept in the window, then it starts.`;
      if (asks === 'question') return `${launcher} is asking you something. Answer it in the window, then ${title} starts.`;
      if (asks === 'account') return `${title} also needs your ${second} account. Sign in to it in the window, then the game starts.`;
      if (asks === 'setup') return `${launcher} sets up ${title} for its first start. This can take a few minutes.`;
      if (verified) return `${launcher} confirms that you own ${title}. It starts now.`;
      return tells ? `${launcher} is checking that you own ${title}, then starts it…` : `${launcher} is open. If it asks you to sign in, use your own account in this window. ${title} starts right after.`;
    case 'running':
      return `${title} is running.`;
    case 'closed':
      if (reason === 'store_closed') return `${launcher} was closed, so this session is ending.`;
      if (reason === 'signed_out') return `You signed out of ${launcher}, so this session is ending.`;
      return `${title} was closed, so this session is ending.`;
    case 'failed':
      switch (reason as LaunchFailure) {
        case 'closed_at_once':
          return `${title} closed right after it started, twice. Try again, or open it yourself in ${launcher}.`;
        case 'did_not_start':
          // the store said yes, so it isn't the account: never send them off to look for a fault that is ours
          if (verified) return `${launcher} confirmed that you own ${title}, but the game didn't start. The fault is on our side, and it cost you no playtime. Press "Try again".`;
          return `${launcher} didn't start ${title}. Usually ${tells ? '' : 'nobody is signed in, '}the signed-in account doesn't own it, or ${launcher} is asking something in its window.`;
        case 'not_owned':
          return `${launcher} says that the account you signed in with doesn't own ${title}. None of your time was used.`;
        case 'second_closed':
          return `${title} also needs your ${second} account, but that window was closed before the game started. Press "Try again" and sign in there.`;
        case 'no_sign_in':
          return `Nobody signed in to ${launcher}, so ${title} couldn't start.`;
        case 'not_clean':
          return `This machine still has someone else's sign-in, so nothing was opened. Leave and start again in a moment.`;
        case 'other_game':
          return `${other ?? 'Another game'} is running on this machine, not ${title}. Close it in the picture, then try again.`;
        case 'launcher_did_not_open':
          return `${launcher} didn't open. Try again in a moment.`;
        default:
          return `${title} can't be started on this machine right now.`;
      }
  }
}
