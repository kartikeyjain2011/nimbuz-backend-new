import { describe, expect, it } from 'vitest';
import { assign, estimateWaits, failMessage, freeIn, playTimes, toMinutes, Turns, type FreeRig, type RigLoad, type Waiting } from './play.rules';

const MIN = 60_000;
const main = (id: string, plan: Waiting['plan'] = 'standard'): Waiting => ({ id, kind: 'main', plan });
const trial = (id: string): Waiting => ({ id, kind: 'trial', plan: 'trial' });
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
