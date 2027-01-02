import { describe, expect, it } from 'vitest';
import { clientOf, plainIp } from './client-addresses';

describe('who is at the other end', () => {
  it('writes an address in one way, and takes nothing else for one', () => {
    expect(plainIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(plainIp(' 2001:db8::1%en0 ')).toBe('2001:db8::1');
    for (const no of [undefined, null, '', 'user_2abc', '203.0.113', 'unknown']) expect(plainIp(no)).toBeNull();
  });

  it('takes the country from Cloudflare when it knows one, and cuts a long browser name', () => {
    const c = clientOf({ headers: { 'cf-ipcountry': 'in', 'user-agent': 'x'.repeat(900) } }, '203.0.113.7');
    expect([c.ip, c.country, c.userAgent?.length]).toEqual(['203.0.113.7', 'IN', 400]);
    expect(clientOf({ headers: { 'cf-ipcountry': 'XX' } }, undefined)).toEqual({ ip: null, country: null, userAgent: null });
    // the Tor network
    expect(clientOf({ headers: { 'cf-ipcountry': 'T1' } }, '203.0.113.7').country).toBe('T1');
  });
});
