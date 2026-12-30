import { describe, expect, it } from 'vitest';
import { activePlan, current, price, startResolution, tier, trialPrice } from './plans';

const future = new Date(Date.now() + 86_400_000);
const past = new Date(Date.now() - 86_400_000);

describe('pricing', () => {
  it('founding yearly prices include 18% GST, matching the pricing sheet', () => {
    expect(price('standard', true)).toEqual({ base: 3999, gst: 719.82, total: 4719 });
    expect(price('performance', true)).toEqual({ base: 7499, gst: 1349.82, total: 8849 });
  });

  it('regular prices after the founding spots are gone are 25% higher', () => {
    expect(price('standard', false)).toEqual({ base: 4999, gst: 899.82, total: 5899 });
    expect(price('performance', false)).toEqual({ base: 9499, gst: 1709.82, total: 11209 });
  });

  it('the ₹99 trial is GST-inclusive and only covers Standard-tier games', () => {
    expect(trialPrice()).toEqual({ base: 83.9, gst: 15.1, total: 99 });
    expect(tier('trial')).toBe(tier('standard'));
    expect(tier('trial')).toBeLessThan(tier('performance'));
  });

  it('retired plans map onto the two current plans', () => {
    expect(current('basic')).toBe('standard');
    expect(current('pro')).toBe('performance');
    expect(current('ultimate')).toBe('performance');
    expect(tier('performance')).toBeGreaterThan(tier('standard'));
    expect(tier('ultimate')).toBe(tier('performance')); // old Ultimate members keep everything
  });
});

describe('activePlan — only paid cycles can play', () => {
  it('grants play for an active (charged) subscription', () => {
    expect(activePlan({ plan: 'performance', status: 'active', currentEnd: future })).toBe('performance');
  });

  it('never grants play before the first charge, or after a failed renewal', () => {
    for (const status of ['created', 'authenticated', 'halted', 'expired']) {
      expect(activePlan({ plan: 'performance', status, currentEnd: future })).toBeNull();
    }
  });

  it('keeps access until the end of an already-paid cycle after cancelling or while a renewal retries', () => {
    expect(activePlan({ plan: 'standard', status: 'cancelled', currentEnd: future })).toBe('standard');
    expect(activePlan({ plan: 'standard', status: 'pending', currentEnd: future })).toBe('standard');
    expect(activePlan({ plan: 'standard', status: 'cancelled', currentEnd: past })).toBeNull();
    expect(activePlan({ plan: 'standard', status: 'pending', currentEnd: null })).toBeNull();
  });

  it('a one-time plan stops granting play when its year is over', () => {
    expect(activePlan({ plan: 'performance', status: 'active', currentEnd: future })).toBe('performance');
    expect(activePlan({ plan: 'performance', status: 'active', currentEnd: past })).toBeNull();
  });

  it('no subscription, no play', () => {
    expect(activePlan(null)).toBeNull();
  });
});

describe('startResolution', () => {
  it('gives what was asked for, up to the plan', () => {
    expect(startResolution('720p', 'performance')).toBe('720p');
    expect(startResolution('1440', 'performance')).toBe('1440p');
    expect(startResolution('2160p', 'standard')).toBe('1080p');
    expect(startResolution('2160p', 'trial')).toBe('1080p');
  });

  it('falls back to the plan for anything else', () => {
    for (const odd of [undefined, '', '4k', '1p', '1080p; drop', '99999p']) expect(startResolution(odd, 'performance')).toBe('2160p');
  });
});
