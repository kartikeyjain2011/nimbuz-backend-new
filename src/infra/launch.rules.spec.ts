import { isInside, launchMessage, nextStep, reloadAnswer, type Launch, type LaunchFacts } from './launch.rules';

const launch = (l: Partial<Launch> = {}): Launch => ({ state: 'opening', attempt: 1, needs: null, openedSeconds: 10, signInSeconds: 0, there: true, tells: true, ...l });
const facts = (f: Partial<LaunchFacts> = {}): LaunchFacts => ({ id: 'x', attempt: 1, launcherUp: true, signedIn: true, ...f });

describe('launching a game', () => {
  it('goes through the real steps', () => {
    expect(nextStep(launch(), facts({ launcherUp: false }))).toEqual({ state: 'opening' });
    expect(nextStep(launch(), facts({ signedIn: false }))).toEqual({ state: 'sign_in' });
    expect(nextStep(launch(), facts())).toEqual({ state: 'starting' });
    expect(nextStep(launch(), facts({ program: 'a\\b.exe', aliveSeconds: 3 }))).toEqual({ state: 'starting' });
    expect(nextStep(launch(), facts({ program: 'a\\b.exe', aliveSeconds: 9 }))).toEqual({ state: 'running' });
  });

  it('opens a game again when it closed at once, and only one time', () => {
    const gone = { ranSeconds: 15, goneSeconds: 25 };
    expect(nextStep(launch({ state: 'running' }), facts(gone))).toEqual({ state: 'opening', again: true });
    expect(nextStep(launch({ state: 'running', attempt: 2 }), facts({ ...gone, attempt: 2 }))).toEqual({ state: 'failed', reason: 'closed_at_once' });
  });

  it('gives a game time to restart itself', () => {
    expect(nextStep(launch({ state: 'running' }), facts({ ranSeconds: 15, goneSeconds: 1 }))).toEqual({ state: 'running' });
    // a game behind a second launcher gets longer to come back
    expect(nextStep(launch({ state: 'running', needs: 'rockstar' }), facts({ ranSeconds: 300, goneSeconds: 5 }))).toEqual({ state: 'running' });
    expect(nextStep(launch({ state: 'running', needs: 'rockstar' }), facts({ ranSeconds: 300, goneSeconds: 6 }))).toEqual({ state: 'closed' });
    expect(nextStep(launch({ state: 'running' }), facts({ ranSeconds: 300, goneSeconds: 2 }))).toEqual({ state: 'closed' });
    // PlayGTAV.exe ends while Rockstar's launcher is still on its way to the game
    expect(nextStep(launch({ state: 'starting', needs: 'rockstar' }), facts({ ranSeconds: 4, goneSeconds: 60 }))).toEqual({ state: 'starting' });
    expect(nextStep(launch({ state: 'starting', needs: 'rockstar' }), facts({ ranSeconds: 4, goneSeconds: 95 }))).toEqual({ state: 'opening', again: true });
  });

  it('leaves a player alone who signs in to the second store, also when the start program ran for ten seconds', () => {
    // Red Dead Redemption 2 on 2 January 2027: it was called running, went to Rockstar's launcher, and was opened again after six seconds
    const ran = launch({ state: 'running', needs: 'rockstar', openedSeconds: 60 });
    expect(nextStep(ran, facts({ ranSeconds: 12, goneSeconds: 7, asks: 'account', second: 'rockstar' }))).toEqual({ state: 'starting' });
    expect(nextStep(ran, facts({ ranSeconds: 12, goneSeconds: 200, asks: 'account', second: 'rockstar' }))).toEqual({ state: 'starting' });
    expect(nextStep(ran, facts({ ranSeconds: 12, goneSeconds: 60 }))).toEqual({ state: 'starting' });
    // not for ever, and a game that was played and closed still ends at once
    expect(nextStep(ran, facts({ ranSeconds: 12, goneSeconds: 301, asks: 'account', second: 'rockstar' }))).toEqual({ state: 'opening', again: true });
    expect(nextStep(ran, facts({ ranSeconds: 600, goneSeconds: 6, asks: 'account', second: 'rockstar' }))).toEqual({ state: 'closed' });
    // without a second store nothing changes
    expect(nextStep(launch({ state: 'running' }), facts({ ranSeconds: 12, goneSeconds: 2 }))).toEqual({ state: 'opening', again: true });
  });

  it("gives Rockstar's launcher the time to renew itself, and the others as before", () => {
    const l = launch({ state: 'starting', needs: 'rockstar' });
    expect(nextStep(l, facts({ second: 'rockstar', secondGone: 30 }))).toEqual({ state: 'starting' });
    expect(nextStep(l, facts({ second: 'rockstar', secondGone: 46 }))).toEqual({ state: 'failed', reason: 'second_closed' });
    expect(nextStep(l, facts({ second: 'ea', secondGone: 9 }))).toEqual({ state: 'failed', reason: 'second_closed' });
  });

  it('lets the sign-in be loaded again only while it is open, by a PC that can do it, and not all the time', () => {
    const l = { state: 'sign_in', reloadsAsked: 0, reloadsDone: 0, signedInAt: null } as const;
    expect(reloadAnswer(l, null)).toBe('yes');
    expect(reloadAnswer(l, 14.9)).toBe('too_soon');
    expect(reloadAnswer(l, 15)).toBe('yes');
    expect(reloadAnswer({ ...l, reloadsDone: null }, null)).toBe('not_now');
    expect(reloadAnswer({ ...l, signedInAt: new Date() }, null)).toBe('not_now');
    for (const state of ['queued', 'opening', 'starting', 'running', 'closed', 'failed'] as const) expect(reloadAnswer({ ...l, state }, null)).toBe('not_now');
  });

  it('waits for the player when the store asks something, and says what', () => {
    const late = launch({ openedSeconds: 500 });
    expect(nextStep(late, facts())).toEqual({ state: 'failed', reason: 'did_not_start' });
    for (const asks of ['agreement', 'question', 'setup'] as const) expect(nextStep(late, facts({ asks }))).toEqual({ state: 'starting' });
    expect(nextStep(late, facts({ asks: 'agreement', owned: false }))).toEqual({ state: 'failed', reason: 'not_owned' });
    expect(launchMessage('starting', null, 'Steam', 'Battlefield 1', null, true, 'agreement')).toMatch(/^Steam asks you to accept the licence agreement of Battlefield 1/);
  });

  it("doesn't wait for ever at the installers, and doesn't blame the account after a yes", () => {
    const late = launch({ openedSeconds: 100 });
    expect(nextStep(late, facts({ asks: 'setup', installing: 20 }))).toEqual({ state: 'starting' });
    expect(nextStep(late, facts({ asks: 'setup', installing: 61, owned: true }))).toEqual({ state: 'failed', reason: 'did_not_start' });
    // a download of saves or mods may take longer
    expect(nextStep(launch({ openedSeconds: 900 }), facts({ asks: 'setup' }))).toEqual({ state: 'starting' });
    // the game came after all
    expect(nextStep(late, facts({ asks: 'setup', installing: 70, program: 'a\\b.exe', aliveSeconds: 9 }))).toEqual({ state: 'running' });
    expect(launchMessage('failed', 'did_not_start', 'Steam', 'HITMAN', null, true, null, true)).toMatch(/^Steam confirmed that you own HITMAN, but the game didn't start\. The fault is on our side/);
    expect(launchMessage('failed', 'did_not_start', 'Steam', 'HITMAN')).toMatch(/doesn't own it/);
  });

  it('takes a game that was played as closed by the player', () => {
    expect(nextStep(launch({ state: 'running' }), facts({ ranSeconds: 600, goneSeconds: 25 }))).toEqual({ state: 'closed' });
  });

  it("doesn't reopen a game someone quit, or one nobody is there for", () => {
    expect(nextStep(launch({ state: 'running' }), facts({ ranSeconds: 45, goneSeconds: 25 }))).toEqual({ state: 'closed' });
    expect(nextStep(launch({ state: 'running', there: false }), facts({ ranSeconds: 15, goneSeconds: 25 }))).toEqual({ state: 'closed' });
  });

  it("doesn't claim a sign-in the launcher says nothing about", () => {
    expect(nextStep(launch({ openedSeconds: 10 }), facts({ signedIn: null }))).toEqual({ state: 'opening' });
    expect(nextStep(launch({ openedSeconds: 10, tells: false }), facts({ signedIn: null }))).toEqual({ state: 'starting' });
    expect(launchMessage('starting', null, 'Ubisoft Connect', "Assassin's Creed II", null, false)).toMatch(/If it asks you to sign in, use your own account/);
    expect(launchMessage('starting', null, 'Steam', 'HITMAN')).toBe('Steam is checking that you own HITMAN, then starts it…');
  });

  it('never takes another game for the one that was asked for', () => {
    expect(nextStep(launch(), facts({ other: 'EpicGames\\GTAV\\GTA5.exe' }))).toEqual({ state: 'failed', reason: 'other_game' });
    expect(nextStep(launch(), facts({ program: 'a\\b.exe', aliveSeconds: 9, other: 'EpicGames\\GTAV\\GTA5.exe' }))).toEqual({ state: 'running' });
    expect(launchMessage('failed', 'other_game', 'Epic Games', 'HITMAN', 'Grand Theft Auto V')).toMatch(/^Grand Theft Auto V is running on this machine, not HITMAN/);
    // folders that only start the same are different games
    expect(isInside('SteamLibrary\\steamapps\\common\\Watch_Dogs2\\bin\\WatchDogs2.exe', 'SteamLibrary\\steamapps\\common\\Watch_Dogs')).toBe(false);
    expect(isInside('ubisoft\\watch_dogs2\\bin\\WatchDogs2.exe', 'Ubisoft\\WATCH_DOGS2')).toBe(true);
    expect(isInside(null, 'Ubisoft\\WATCH_DOGS2')).toBe(false);
  });

  it('gives up with the reason', () => {
    expect(nextStep(launch({ openedSeconds: 61 }), facts({ launcherUp: false }))).toEqual({ state: 'failed', reason: 'launcher_did_not_open' });
    expect(nextStep(launch({ openedSeconds: 241 }), facts())).toEqual({ state: 'failed', reason: 'did_not_start' });
    expect(nextStep(launch({ openedSeconds: 320, signInSeconds: 301 }), facts({ signedIn: false }))).toEqual({ state: 'failed', reason: 'no_sign_in' });
    expect(nextStep(launch(), facts({ error: 'link_refused' }))).toEqual({ state: 'failed', reason: 'refused' });
    expect(nextStep(launch(), facts({ error: 'something new' }))).toEqual({ state: 'failed', reason: 'refused' });
  });

  it("doesn't count signing in or updating against the game", () => {
    expect(nextStep(launch({ openedSeconds: 330, signInSeconds: 200 }), facts())).toEqual({ state: 'starting' });
    expect(nextStep(launch({ openedSeconds: 900 }), facts({ updating: true }))).toEqual({ state: 'starting' });
  });

  it('keeps a running game when the player closes the store or signs out of it', () => {
    const game = { program: 'EpicGames\\AlienIsolation\\AI.exe', aliveSeconds: 300 };
    expect(nextStep(launch({ state: 'running' }), facts({ ...game, launcherUp: false, signedIn: null, launcherGone: 120 }))).toEqual({ state: 'running' });
    expect(nextStep(launch({ state: 'running' }), facts({ ...game, signedIn: false, signedOut: 30 }))).toEqual({ state: 'running' });
    // it opens itself again to apply a setting
    expect(nextStep(launch({ state: 'running' }), facts({ launcherUp: false, launcherGone: 120, ranSeconds: 300, goneSeconds: 1 }))).toEqual({ state: 'running' });
    // and ends when the game is closed too
    // (and it was the game that they closed last)
    expect(nextStep(launch({ state: 'running' }), facts({ launcherUp: false, launcherGone: 120, ranSeconds: 300, goneSeconds: 2 }))).toEqual({ state: 'closed' });
    expect(nextStep(launch({ state: 'running' }), facts({ signedIn: false, signedOut: 50, ranSeconds: 300, goneSeconds: 2 }))).toEqual({ state: 'closed' });
  });

  it('ends when the store is closed before the game runs', () => {
    expect(nextStep(launch(), facts({ launcherUp: false, launcherGone: 4 }))).toEqual({ state: 'closed', reason: 'store_closed' });
    expect(nextStep(launch(), facts({ signedIn: false, signedOut: 4 }))).toEqual({ state: 'closed', reason: 'signed_out' });
  });
});
