import { capacity, replay, withoutRetries, type Arrival } from './capacity';

const MIN = 60_000;
/** Slow and obvious: machine by machine, the one that is free first takes the next player. */
function slowly(arrivals: { at: number; hold: number }[], machines: number, turnaround: number) {
  const free = Array.from({ length: machines }, () => -Infinity);
  return arrivals.map((a) => {
    const best = free.indexOf(Math.min(...free)), start = Math.max(a.at, free[best]);
    free[best] = start + (a.hold + turnaround) * 1000;
    return (start - a.at) / 1000;
  });
}

describe('machines needed', () => {
  it('replays arrivals like the slow version does', () => {
    for (let round = 0; round < 200; round++) {
      let at = 0;
      const list = Array.from({ length: 1 + Math.floor(Math.random() * 60) }, () => ({ at: (at += Math.floor(Math.random() * 8) * MIN), hold: Math.floor(Math.random() * 90) * 60 }));
      const machines = 1 + Math.floor(Math.random() * 8), turnaround = Math.random() < 0.5 ? 0 : 60;
      expect(replay(list, machines, turnaround)).toEqual(slowly(list, machines, turnaround));
    }
  });

  it('answers the question for three players at once', () => {
    const three: Arrival[] = ['a', 'b', 'c'].map((person, i) => ({ person, at: i * MIN, hold: 30 * 60 }));
    const ask = (waitMinutes: number, machinesNow = 1) => capacity(three, { typicalSeconds: 60, turnaroundSeconds: 0, waitMinutes, share: 100, machinesNow })!;
    expect(ask(5)).toMatchObject({ forNoWait: 3, forWait: 3 });
    expect(ask(30)).toMatchObject({ forNoWait: 3, forWait: 2 }); // the third takes over from the first after 28 min
    expect(ask(60)).toMatchObject({ forWait: 1, withMachinesNow: { machines: 1, waitedLongerPercent: 0, longestWaitMinutes: 58 } });
    expect(ask(5).withMachinesNow!.waitedLongerPercent).toBe(66.7);
  });

  it('never says fewer machines for a shorter wait', () => {
    let at = 0;
    const list = Array.from({ length: 300 }, (_, i) => ({ person: `p${i}`, at: (at += Math.random() * 10 * MIN), hold: 600 + Math.random() * 6000 }));
    const need = [0, 5, 15, 60, 240].map((waitMinutes) => capacity(list, { typicalSeconds: 60, turnaroundSeconds: 60, waitMinutes, share: 95, machinesNow: 3 })!.forWait);
    expect([...need].sort((a, b) => b - a)).toEqual(need);
  });

  it('counts someone who gives up and comes back once', () => {
    const list: Arrival[] = [{ person: 'a', at: 0, hold: null }, { person: 'a', at: 10 * MIN, hold: null }, { person: 'a', at: 20 * MIN, hold: 60 }, { person: 'b', at: 0, hold: null }, { person: 'b', at: 200 * MIN, hold: 60 }];
    expect(withoutRetries(list).map((a) => [a.person, a.at / MIN])).toEqual([['b', 0], ['a', 20], ['b', 200]]);
    expect(capacity([], { typicalSeconds: 60, turnaroundSeconds: 0, waitMinutes: 5, share: 95, machinesNow: 1 })).toBeNull();
  });
});
