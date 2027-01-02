import { describe, expect, it } from 'vitest';
import { holding } from './reports.service';
import { compared, copies, numbers, type Series, toolsOf } from './system.service';

const series = (name: string, metric: Record<string, string>, value: number): Series => ({ metric: { __name__: name, ...metric }, value: [0, String(value)] });

describe('is everything working?', () => {
  it('says how many copies run, and never calls silence "works"', () => {
    const n = numbers([
      series('nimbus_part_ready', { part: 'nimbus-api' }, 2), series('nimbus_part_wanted', { part: 'nimbus-api' }, 2),
      series('nimbus_part_ready', { part: 'cloudflared' }, 1), series('nimbus_part_wanted', { part: 'cloudflared' }, 2),
      series('nimbus_part_ready', { part: 'relay' }, 0), series('nimbus_part_wanted', { part: 'relay' }, 2),
      series('nimbus_part_ready', { part: 'switched-off' }, 0), series('nimbus_part_wanted', { part: 'switched-off' }, 0),
    ]);
    expect(['nimbus-api', 'cloudflared', 'relay', 'switched-off', 'never-heard-of'].map((p) => copies(n, p).state)).toEqual(['ok', 'look', 'down', 'down', 'unknown']);
    expect(copies(numbers([]), 'nimbus-api')).toEqual({ state: 'unknown', ready: null, wanted: null });
  });

  it('a comparison that is old, failed or found something is not fine', () => {
    const now = Date.parse('2027-01-02T12:00:00Z'), ago = (min: number) => new Date(now - min * 60_000);
    const check = (o: object) => ({ service: 'razorpay', okAt: ago(5), checked: 12, repaired: 0, open: 0, detail: {}, lastError: null, ...o });
    expect(compared('razorpay', check({}), now).state).toBe('ok');
    expect(compared('razorpay', undefined, now).state).toBe('unknown');
    expect(compared('razorpay', check({ okAt: null }), now).state).toBe('unknown');
    expect(compared('razorpay', check({ okAt: ago(36) }), now).state).toBe('down');
    expect(compared('clerk', check({ okAt: ago(36) }), now).state).toBe('ok'); // that one is looked at every half hour
    expect(compared('razorpay', check({ lastError: 'timeout' }), now)).toEqual({ state: 'down', says: 'The last look failed: timeout' });
    expect(compared('razorpay', check({ open: 2, detail: { open: { not_booked: 2 } } }), now)).toEqual({ state: 'look', says: '2 things to decide: 2 × not booked' });
  });
});

describe('the links to our other tools', () => {
  it('are only real ones, and a wrong setting takes nothing else down', () => {
    expect(toolsOf('[{"name":"Grafana","what":"Charts","url":"https://x.grafana.net/d/live"},{"name":"Trick","url":"javascript:alert(1)"},{"name":"Plain","url":"http://x.test/"},{"url":"https://x.test/"},null]')).toEqual([{ name: 'Grafana', what: 'Charts', url: 'https://x.grafana.net/d/live' }]);
    for (const wrong of [undefined, '', 'not json', '{"name":"x"}', '5']) expect(toolsOf(wrong)).toEqual([]);
  });
});

describe('what somebody types into the search', () => {
  it('has no wildcards', () => {
    expect(holding(' 50%_a\\b ')).toBe('%50\\%\\_a\\\\b%');
  });
});
