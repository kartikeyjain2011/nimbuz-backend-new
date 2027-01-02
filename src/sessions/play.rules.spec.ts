import { describe, expect, it } from 'vitest';
import { onePlayerPerGame } from '../common/plans';
import { assign, estimateWaits, failMessage, freeIn, playTimes, toMinutes, Turns, type FreeRig, type RigLoad, type Waiting } from './play.rules';

const MIN = 60_000;
const main = (id: string, plan: Waiting['plan'] = 'standard', game = id): Waiting => ({ id, kind: 'main', plan, game });
const trial = (id: string, game = id): Waiting => ({ id, kind: 'trial', plan: 'trial', game });
const small = (name: string): FreeRig => ({ name, tier: 'standard' });
const big = (name: string): FreeRig => ({ name, tier: 'performance' });
const plenty = { seats: 99, trials: 99 };

describe('who gets a machine', () => {
  it('goes by the line', () => {
    expect(assign([main('a'), main('b')], [small('r1')], plenty)).toEqual([{ id: 'a', rig: 'r1' }]);
  });

  it('never calls a player for a machine their plan does not run on, and lets the one behind have it', () => {
    expect(assign([main('p', 'performance'), main('s')], [small('r1')], plenty)).toEqual([{ id: 's', rig: 'r1' }]);
  });

  it('gives everyone the smallest machine that fits, so the big one is left for the plan that needs it', () => {
    expect(assign([main('s'), main('p', 'performance')], [big('big'), small('small')], plenty)).toEqual([
      { id: 's', rig: 'small' },
      { id: 'p', rig: 'big' },
    ]);
  });

  it('serves trials only with what no paying player in line can use', () => {
    expect(assign([trial('t'), main('s')], [small('r1')], plenty)).toEqual([{ id: 's', rig: 'r1' }]);
    expect(assign([main('p', 'performance'), trial('t')], [small('r1')], plenty)).toEqual([{ id: 't', rig: 'r1' }]);
  });

  it('respects the region size and the number of trials at once', () => {
    const rigs = [small('r1'), small('r2'), small('r3')];
    expect(assign([main('a'), main('b')], rigs, { seats: 1, trials: 9 })).toHaveLength(1);
    expect(assign([trial('a'), trial('b')], rigs, { seats: 9, trials: 1 })).toHaveLength(1);
    expect(assign([main('a')], rigs, { seats: 0, trials: 9 })).toEqual([]);
  });
});

describe('players are spread over servers and graphics cards', () => {
  const at = (name: string, node: string, card: string, tier: FreeRig['tier'] = 'standard'): FreeRig => ({ name, tier, node, card });
  const loads = [
    { node: 'n1', card: '16', players: 2 },
    { node: 'n1', card: '38', players: 1 },
    { node: 'n2', card: '16', players: 1 },
  ];
  const rigFor = (rigs: FreeRig[], who = [main('a')]) => assign(who, rigs, plenty, loads).map((t) => t.rig);

  it('takes the card with the fewest players, then the server with the fewest, then the longest free', () => {
    // the same card number on two servers is two cards
    expect(rigFor([at('busy', 'n1', '16'), at('one', 'n2', '16'), at('none', 'n1', '82')])).toEqual(['none']);
    expect(rigFor([at('full-server', 'n1', '82'), at('quiet-server', 'n2', '82')])).toEqual(['quiet-server']);
    expect(rigFor([at('longest', 'n3', '16'), at('later', 'n3', '38')])).toEqual(['longest']);
  });

  it('counts the players it has just placed, so four at once get four cards', () => {
    const rigs = ['16', '38', '82', 'ac'].flatMap((card) => [1, 2, 3].map((i) => at(`n3-${card}-${i}`, 'n3', card)));
    const got = rigFor(rigs, ['a', 'b', 'c', 'd', 'e'].map((x) => main(x)));
    expect(new Set(got.slice(0, 4).map((r) => r.split('-')[1])).size).toBe(4);
    expect(new Set(got).size).toBe(5);
  });

  it('still gives the smaller size first, and works without knowing where a PC is', () => {
    expect(rigFor([at('big-idle', 'n3', 'ac', 'performance'), at('small-busy', 'n1', '16')])).toEqual(['small-busy']);
    expect(rigFor([small('unknown'), at('busy', 'n1', '16')])).toEqual(['unknown']);
    expect(assign([main('a')], [small('r1'), small('r2')], plenty)).toEqual([{ id: 'a', rig: 'r1' }]);
  });
});

describe('one player per game', () => {
  const rigs = [big('r1'), big('r2'), big('r3')];
  const rule = { ...plenty, onePerGame: true };
  const ids = (line: Waiting[], room = rule) => assign(line, rigs, room).map((t) => t.id);

  it('lets one Standard or trial player into a game, Standard first, and never holds up other games', () => {
    expect(ids([trial('t', 'gta'), main('a', 'standard', 'gta'), main('b', 'standard', 'gta'), main('c', 'standard', 'fifa')])).toEqual(['a', 'c']);
  });

  it('never makes Performance wait for a game', () => {
    expect(ids([main('p', 'performance', 'gta'), main('q', 'performance', 'gta'), main('a', 'standard', 'gta')])).toEqual(['p', 'q']);
  });

  it('can be switched off', () => {
    expect(ids([main('a', 'standard', 'gta'), main('b', 'standard', 'gta')], { ...plenty, onePerGame: false })).toEqual(['a', 'b']);
    expect(onePlayerPerGame({})).toBe(true);
    expect(onePlayerPerGame({ ONE_PLAYER_PER_GAME: 'false' })).toBe(false);
  });
});

describe('how long it takes', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const ago = (min: number) => new Date(now - min * MIN);
  const opts = { now, typical: 45 * MIN, trialMs: 10 * MIN, maxTrials: 2, seats: 10 };
  const playing = (min: number, more: Partial<NonNullable<RigLoad['session']>> = {}): RigLoad => ({ tier: 'performance', status: 'in_use', statusAt: ago(min), session: { trial: false, startedAt: ago(min), runningAt: ago(min), endsAt: null, ...more } });

  it('counts from what is running now, one player after the other', () => {
    const waits = estimateWaits([main('a'), main('b')], [playing(15)], opts);
    expect(waits.get('a')).toBe(31.5 * MIN); // 30 minutes left, then a minute and a half to get it ready
    expect(waits.get('b')).toBe(78 * MIN);
  });

  it('knows when a session has to end', () => {
    expect(freeIn(playing(200, { endsAt: new Date(now + 5 * MIN) }), now, opts.typical, opts.trialMs)).toBe(6.5 * MIN);
    expect(freeIn({ tier: 'standard', status: 'free', statusAt: ago(1) }, now, opts.typical, opts.trialMs)).toBe(0);
  });

  it('uses the machine that is free first', () => {
    expect(estimateWaits([main('a')], [playing(5), playing(40)], opts).get('a')).toBe(12.75 * MIN);
  });

  it('says nothing when no machine can run the plan', () => {
    const only: RigLoad = { ...playing(5), tier: 'standard' };
    expect(estimateWaits([main('p', 'performance')], [only], opts).get('p')).toBeNull();
    expect(estimateWaits([main('a')], [], opts).get('a')).toBeNull();
    expect(toMinutes(null)).toBeNull();
    expect(toMinutes(10_000)).toBe(1);
  });

  it('waits for the game as well as for a machine, without holding up the next player', () => {
    const free: RigLoad = { tier: 'performance', status: 'free', statusAt: ago(1) };
    const line = [main('a', 'standard', 'gta'), main('b', 'standard', 'gta'), main('p', 'performance', 'gta'), main('c', 'standard', 'fifa')];
    const waits = estimateWaits(line, [free, free, free, free], { ...opts, games: new Map([['gta', 20 * MIN]]) });
    expect(waits.get('p')).toBe(0);
    expect(waits.get('c')).toBe(0);
    expect(waits.get('a')).toBe(45 * MIN); // the Performance player who goes in now is in the game too
    expect(waits.get('b')).toBe(90 * MIN);
  });

  it('puts trials behind the paying players', () => {
    const waits = estimateWaits([trial('t'), main('a')], [playing(15)], opts);
    expect(waits.get('a')!).toBeLessThan(waits.get('t')!);
  });
});

describe('one at a time', () => {
  it('lets calls that arrive meanwhile share the next run', async () => {
    const turns = new Turns();
    let runs = 0;
    let at = 0;
    let most = 0;
    const job = async () => {
      runs++;
      most = Math.max(most, ++at);
      await new Promise((r) => setTimeout(r, 10));
      at--;
      return runs;
    };
    expect(await Promise.all([1, 2, 3, 4].map(() => turns.run('mumbai', job)))).toEqual([1, 2, 2, 2]);
    expect(most).toBe(1);
  });

  it('goes on after a failure', async () => {
    const turns = new Turns();
    const failing = turns.run('mumbai', () => Promise.reject(new Error('database gone')));
    const next = turns.run('mumbai', async () => 'fine');
    await expect(failing).rejects.toThrow('database gone');
    expect(await next).toBe('fine');
  });
});

describe('settings', () => {
  it('uses the defaults for anything missing or senseless', () => {
    expect(playTimes({}).hold).toBe(120_000);
    expect(playTimes({ QUEUE_READY_SECONDS: '-5', SESSION_GRACE_SECONDS: 'soon' })).toMatchObject({ hold: 120_000, grace: 180_000 });
    expect(playTimes({ QUEUE_READY_SECONDS: '30', MAX_SESSION_HOURS: '4' })).toMatchObject({ hold: 30_000, longest: 4 * 3_600_000 });
  });

  it('never shows players a technical reason', () => {
    for (const r of ['boot_failed', 'never_connected', null]) expect(failMessage(r)).toMatch(/nothing was counted/);
  });
});
