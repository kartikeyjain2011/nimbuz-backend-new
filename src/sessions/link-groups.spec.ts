import { describe, expect, it } from 'vitest';
import { LinkGroups, networkOf, weight, type LinkReport } from './link-groups';

const small = { targetFps: 60, height: 1080 };
const big = { targetFps: 120, height: 1080 };
const report = (
  kind: typeof small,
  goodputKbps: number,
  lossPercent: number,
): LinkReport => ({ ...kind, goodputKbps, lossPercent });

/** A line that carries `lineKbps`: what is sent beyond that is lost, in equal proportion. */
function play(
  lineKbps: number,
  seconds: number,
  wants = { small: 53_000, big: 35_000 },
  groups = new LinkGroups(),
  from = 0,
) {
  const cap = { small: Infinity, big: Infinity };
  const trace: { sent: number; loss: number; small: number; big: number }[] =
    [];
  for (let t = from; t < from + seconds; t += 2) {
    const sent = {
      small: Math.min(wants.small, cap.small),
      big: Math.min(wants.big, cap.big),
    };
    const total = sent.small + sent.big;
    const kept = Math.min(1, lineKbps / total);
    const loss = (1 - kept) * 100;
    cap.small =
      groups.report(
        'home',
        'small',
        report(small, sent.small * kept, loss),
        t * 1000,
      )?.capKbps ?? cap.small;
    cap.big =
      groups.report(
        'home',
        'big',
        report(big, sent.big * kept, loss),
        t * 1000 + 500,
      )?.capKbps ?? cap.big;
    trace.push({ sent: total, loss, ...sent });
  }
  return trace;
}

describe('streams on one internet line', () => {
  it('brings the two frozen streams of 30 December back inside a 38.5 Mbps line and keeps them there', () => {
    const trace = play(38_500, 300);
    expect(trace[0].loss).toBeGreaterThan(50);
    const settled = trace.filter((_, i) => i * 2 >= 10);
    // probing touches the edge now and then, but never again what froze both pictures
    expect(Math.max(...settled.map((s) => s.loss))).toBeLessThan(8);
    expect(
      settled.filter((s) => s.loss === 0).length / settled.length,
    ).toBeGreaterThan(0.95);
    const last = trace.at(-1)!;
    expect(last.big / last.small).toBeCloseTo(weight(big) / weight(small), 1);
    expect(last.small).toBeGreaterThan(12_000);
  });

  it("doesn't cut a second time for loss from before the first cut", () => {
    const trace = play(38_500, 18);
    expect(trace.filter((s) => s.loss > 1).length).toBeLessThanOrEqual(2);
    for (const s of trace.slice(2))
      expect(s.sent).toBeGreaterThan(38_500 * 0.85);
  });

  it('uses more again when the line gets better', () => {
    const groups = new LinkGroups();
    play(20_000, 30, undefined, groups);
    const later = play(60_000, 200, undefined, groups, 30);
    expect(later.at(-1)!.sent).toBeGreaterThan(30_000);
  });

  it('leaves players alone who only have the address in common', () => {
    const g = new LinkGroups();
    for (let t = 0; t < 60_000; t += 2000) {
      expect(g.report('campus', 'a', report(small, 9_000, 30), t)).toBeNull();
      expect(
        g.report('campus', 'b', report(small, 20_000, 0), t + 100),
      ).toBeNull();
    }
  });

  it('never mixes different networks', () => {
    const g = new LinkGroups();
    for (let t = 0; t < 20_000; t += 2000) {
      expect(g.report('one', 'a', report(small, 20_000, 40), t)).toBeNull();
      expect(g.report('two', 'b', report(small, 20_000, 40), t)).toBeNull();
    }
  });

  it('sets the remaining stream free when the other one ends', () => {
    const g = new LinkGroups();
    g.report('home', 'a', report(small, 20_000, 60), 0);
    expect(g.report('home', 'b', report(small, 18_000, 48), 100)).toMatchObject(
      { capKbps: expect.any(Number) },
    );
    expect(
      g.report('home', 'a', report(small, 16_000, 0), 2_000),
    ).not.toBeNull();
    expect(g.report('home', 'a', report(small, 16_000, 0), 8_000)).toBeNull();
  });

  it('cuts once per moment, not once per report', () => {
    const g = new LinkGroups();
    g.report('home', 'a', report(small, 20_000, 60), 0);
    const first = g.report('home', 'b', report(small, 18_000, 48), 100)!;
    expect(
      g.report('home', 'a', report(small, 10_000, 40), 1_000),
    ).toMatchObject({ version: first.version });
    // the other one's old loss doesn't count again; its new one does
    expect(
      g.report('home', 'a', report(small, 10_000, 40), 5_000)!.version,
    ).toBe(first.version);
    expect(
      g.report('home', 'b', report(small, 9_000, 40), 5_100)!.version,
    ).toBe(first.version + 1);
  });

  it('gives no one more than double, and everyone a playable minimum', () => {
    expect(weight({ targetFps: 500, height: 16_000 })).toBe(2);
    const g = new LinkGroups();
    g.report('home', 'a', report(small, 100, 90), 0);
    expect(g.report('home', 'b', report(small, 100, 90), 100)!.capKbps).toBe(
      3_000,
    );
  });
});

describe('networkOf', () => {
  it('takes an IPv4 address as it is and an IPv6 address by its home network', () => {
    expect(networkOf('::ffff:49.36.1.2')).toBe('49.36.1.2');
    expect(networkOf('2401:4900:8fda:fe01:1:2:3:4')).toBe(
      networkOf('2401:4900:8fda:fe01::9'),
    );
    expect(networkOf('2401:4900:8fda:fe01::9')).not.toBe(
      networkOf('2401:4900:8fda:fe02::9'),
    );
    expect(networkOf('::1')).toBe(networkOf('127.0.0.1'));
    expect(networkOf(undefined)).toBe('unknown');
  });
});
