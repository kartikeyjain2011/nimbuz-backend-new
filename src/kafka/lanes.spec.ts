import { describe, expect, it } from 'vitest';
import { Lanes } from './lanes';

describe('lanes', () => {
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('work side by side, but what has the same name stays in order, also when it fails', async () => {
    const lanes = new Lanes(3), done: string[] = [];
    let now = 0, most = 0;
    const job = (name: string, ms: number, fails = false) => lanes.add(name[0], async () => {
      most = Math.max(most, ++now);
      await later(ms);
      now--;
      done.push(name);
      if (fails) throw new Error('no');
    });
    for (const [n, ms, f] of [['a1', 40], ['b1', 5], ['a2', 1, true], ['c1', 5], ['a3', 1], ['b2', 1]] as [string, number, boolean?][]) await job(n, ms, f);
    await lanes.idle();
    expect(most).toBeLessThanOrEqual(3);
    for (const name of ['a', 'b']) expect(done.filter((d) => d[0] === name)).toEqual([...done.filter((d) => d[0] === name)].sort());
    expect(done).toHaveLength(6);
  });

  it('hold up whoever brings more only while all of them are busy', async () => {
    const lanes = new Lanes(2), from = Date.now(), took: number[] = [];
    for (let i = 0; i < 4; i++) {
      await lanes.add(`n${i}`, () => later(50));
      took.push(Date.now() - from);
    }
    expect(took[1]).toBeLessThan(20);
    expect(took[2]).toBeGreaterThanOrEqual(45);
    await lanes.idle();
    expect(Date.now() - from).toBeLessThan(160);
  });
});
